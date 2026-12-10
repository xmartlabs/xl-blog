import {
  generateClientTokenFromReadWriteToken,
  getPayloadFromClientToken,
} from '@vercel/blob/client';
import type { CollectionConfig, Config, Endpoint, FieldAccess } from 'payload';
import { describe, expect, it } from 'vitest';

import {
  blobStoragePaths,
  blobStoragePlugin,
  isInFolder,
  limitClientUploadSize,
  lockUploadDestination,
} from '../src/lib/blob-storage';
import { MAX_UPLOAD_BYTES } from '../src/lib/upload-limits';

// A syntactically valid read-write token (vercel_blob_rw_<store id>_<secret>); never sent.
const RW_TOKEN = 'vercel_blob_rw_teststore123_secretsecret';

describe('blobStoragePaths (the keys the storage plugin deletes)', () => {
  it('uses the stored prefix, the object key folder and every image size', () => {
    expect(
      blobStoragePaths(
        {
          filename: 'a.png',
          prefix: 'production',
          _objectKey: 'k1',
          sizes: { card: { filename: 'a-800x450.png' }, hero: null },
        },
        'preview'
      )
    ).toEqual(['production/k1/a.png', 'production/k1/a-800x450.png']);
  });

  it('falls back to the collection prefix and sanitizes like the plugin', () => {
    expect(blobStoragePaths({ filename: 'a.png' }, 'preview')).toEqual([
      'preview/a.png',
    ]);
    expect(
      blobStoragePaths(
        { filename: 'a.png', prefix: '', _objectKey: '../production' },
        'preview'
      )
    ).toEqual(['production/a.png']);
    expect(
      blobStoragePaths(
        { filename: 'a.png', prefix: '/preview/../x' },
        'preview'
      )
    ).toEqual(['preview/x/a.png']);
  });

  it('isInFolder matches the folder only, not a name that starts the same', () => {
    expect(isInFolder('preview/a.png', 'preview')).toBe(true);
    expect(isInFolder('preview-2/a.png', 'preview')).toBe(false);
    expect(isInFolder('production/a.png', 'preview')).toBe(false);
  });
});

describe('client upload size limit', () => {
  const issueToken = async (extra: Record<string, unknown> = {}) =>
    generateClientTokenFromReadWriteToken({
      token: RW_TOKEN,
      pathname: 'preview/a.png',
      allowedContentTypes: ['image/png'],
      addRandomSuffix: false,
      cacheControlMaxAge: 60,
      validUntil: 1_900_000_000_000,
      ...extra,
    });
  const handlerReturning =
    (body: unknown, status = 200): Endpoint['handler'] =>
    async () =>
      Response.json(body, { status });

  it('re-signs the plugin’s client token with maximumSizeInBytes, keeping the rest', async () => {
    const clientToken = await issueToken();
    const handler = limitClientUploadSize(
      handlerReturning({ type: 'blob.generate-client-token', clientToken }),
      MAX_UPLOAD_BYTES,
      RW_TOKEN
    );
    const response = await handler({} as never);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { clientToken: string };
    expect(body.clientToken).not.toBe(clientToken);
    expect(getPayloadFromClientToken(body.clientToken)).toEqual({
      ...getPayloadFromClientToken(clientToken),
      maximumSizeInBytes: MAX_UPLOAD_BYTES,
    });
  });

  it('keeps a smaller limit the token already has', async () => {
    const clientToken = await issueToken({ maximumSizeInBytes: 1000 });
    const response = await limitClientUploadSize(
      handlerReturning({ type: 'blob.generate-client-token', clientToken }),
      MAX_UPLOAD_BYTES,
      RW_TOKEN
    )({} as never);
    const { clientToken: limited } = (await response.json()) as {
      clientToken: string;
    };
    expect(getPayloadFromClientToken(limited).maximumSizeInBytes).toBe(1000);
  });

  it('passes other responses through unchanged', async () => {
    for (const [body, status] of [
      [{ clientUploadContext: {}, filename: 'a.png', pathname: 'x' }, 200],
      [{ type: 'blob.upload-completed', response: 'ok' }, 200],
      [{ errors: [{ message: 'Forbidden' }] }, 403],
    ] as const) {
      const response = await limitClientUploadSize(
        handlerReturning(body, status),
        MAX_UPLOAD_BYTES,
        RW_TOKEN
      )({} as never);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(body);
    }
  });

  const media: CollectionConfig = {
    slug: 'media',
    upload: true,
    fields: [{ name: 'alt', type: 'text' }],
  };
  const pluginConfig = async (env: Record<string, string>) =>
    (await blobStoragePlugin(env)({
      collections: [media],
      endpoints: [],
    } as unknown as Config)) as Config;

  it('is applied to the plugin’s client-upload endpoint when Blob is on', async () => {
    const config = await pluginConfig({
      BLOB_READ_WRITE_TOKEN: RW_TOKEN,
      VERCEL_ENV: 'preview',
    });
    const endpoint = config.endpoints?.find((e) =>
      e.path.startsWith('/vercel-blob-client-upload-route')
    );
    // The wrapper (`limitClientUploadSize`), not the plugin's own handler.
    expect(String(endpoint?.handler)).toContain('withMaxUploadSize');
  });

  it('adds no endpoint without a token', async () => {
    const config = await pluginConfig({});
    expect(config.endpoints ?? []).toEqual([]);
  });
});

describe('upload destination fields (prefix, _objectKey)', () => {
  const accessOf = (config: Config, name: string) => {
    const field = config.collections
      ?.find((c) => c.slug === 'media')
      ?.fields.find((f) => 'name' in f && f.name === name) as
      { access?: { create?: FieldAccess; update?: FieldAccess } } | undefined;
    return field?.access;
  };
  const config = lockUploadDestination({
    collections: [
      {
        slug: 'media',
        upload: true,
        fields: [
          { name: 'prefix', type: 'text' },
          { name: '_objectKey', type: 'text' },
          { name: 'alt', type: 'text' },
        ],
      },
      { slug: 'posts', fields: [{ name: 'prefix', type: 'text' }] },
    ],
  } as unknown as Config);

  it('only accepts the destination of a verified client upload', async () => {
    const recorder = config.collections![0].hooks!.beforeOperation!.at(-1)!;
    const run = async (
      file: unknown,
      data: Record<string, unknown>,
      name: 'prefix' | '_objectKey'
    ) => {
      const req = { file, context: {} } as never;
      await recorder({ args: { data }, operation: 'create', req } as never);
      return accessOf(config, name)!.create!({
        req,
        siblingData: data,
      } as never);
    };
    const clientUpload = { clientUploadContext: { prefix: 'preview' } };
    const data = { prefix: 'preview', _objectKey: 'k1' };
    expect(await run(clientUpload, data, 'prefix')).toBe(true);
    expect(await run(clientUpload, data, '_objectKey')).toBe(true);
    // A server upload or a plain save: whatever the request says is ignored.
    expect(await run({ size: 1 }, data, 'prefix')).toBe(false);
    expect(await run(undefined, data, '_objectKey')).toBe(false);
  });

  it('applies to media only', () => {
    expect(accessOf(config, 'alt')).toBeUndefined();
    const posts = config.collections![1].fields[0] as { access?: unknown };
    expect(posts.access).toBeUndefined();
  });
});
