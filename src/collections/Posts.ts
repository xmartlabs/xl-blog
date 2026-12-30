import kebabCase from 'lodash/kebabCase.js';
import type {
  CollectionBeforeChangeHook,
  CollectionConfig,
  FieldHook,
  PayloadRequest,
} from 'payload';
import {
  BlocksFeature,
  FixedToolbarFeature,
  LinkFeature,
  lexicalEditor,
} from '@payloadcms/richtext-lexical';

import {
  admins,
  adminsField,
  adminsOrLinkedAuthor,
  authenticated,
  authenticatedOrPublished,
  isAdminUser,
} from '../access';
import { postBlocks } from '../blocks';
import { LINKABLE_COLLECTIONS } from '../components/rich-text/internal-links';
import { createdByField, setCreatedBy } from '../lib/created-by';
import { onlyAdminsPublish, publishingForAdminsOnly } from '../lib/publishing';
import { isValidThumbnailUrl } from '../lib/safe-url';
import { slugify, toNoonUTC } from '../lib/slug';
import {
  revalidateAfterDelete,
  revalidatePostAfterChange,
} from '../lib/revalidate';

/** Set `req.context.legacyImport` to skip the editorial rules (old posts break some of them). */
const isLegacyImport = (req: PayloadRequest) =>
  Boolean(req.context?.legacyImport);

/** Whether the post has a published version (now or at any time in its history). */
async function hasBeenPublished(id: number | string, req: PayloadRequest) {
  const { totalDocs } = await req.payload.count({
    collection: 'posts',
    where: {
      and: [{ id: { equals: id } }, { _status: { equals: 'published' } }],
    },
    req,
  });
  if (totalDocs > 0) return true;
  const versions = await req.payload.countVersions({
    collection: 'posts',
    where: {
      and: [
        { parent: { equals: id } },
        { 'version._status': { equals: 'published' } },
      ],
    },
    req,
  });
  return versions.totalDocs > 0;
}

/**
 * The slug (URL). Imported posts: kebabCase, as before (their slugs are stored and never
 * re-derived). New posts:
 * - empty → derived from the title (`slugify`: "iOS" → `ios`, no camel-case split);
 * - until the post is first published, the slug follows the title as long as it is still the
 *   one derived from the previous title (autosave stores it after the first keystrokes, so
 *   without this it would freeze at e.g. `my`); once the editor types their own slug, it's
 *   kept;
 * - after the first publication it never changes on its own (old links keep working);
 * - a value that didn't change is kept as-is (legacy slugs aren't re-normalized), and a save
 *   that doesn't send the slug (e.g. the scheduled-publish job) keeps the stored one.
 */
const slugFromTitle: FieldHook = async ({ value, data, originalDoc, req }) => {
  if (isLegacyImport(req)) {
    if (typeof value === 'string' && value.trim()) return kebabCase(value);
    if (typeof data?.title === 'string') return kebabCase(data.title);
    return value;
  }
  const title =
    typeof data?.title === 'string' ? data.title : originalDoc?.title;
  const previous: unknown = originalDoc?.slug;
  const incoming = value === undefined ? previous : value;
  const current = typeof incoming === 'string' ? incoming.trim() : '';

  if (current && current === previous) {
    const stillDerived =
      typeof originalDoc?.title === 'string' &&
      previous === slugify(originalDoc.title);
    if (
      stillDerived &&
      typeof title === 'string' &&
      slugify(title) &&
      originalDoc?.id !== undefined &&
      !(await hasBeenPublished(originalDoc.id, req))
    ) {
      return slugify(title);
    }
    return previous;
  }
  if (current) return slugify(current) || current;
  if (typeof title === 'string' && slugify(title)) return slugify(title);
  return value;
};

/** Post dates are stored as noon UTC of their day (see `toNoonUTC`). */
const dateAtNoonUTC: FieldHook = ({ value, req }) =>
  isLegacyImport(req) ? value : toNoonUTC(value);

/**
 * Preview URLs are relative: the admin panel resolves them against its own origin, so they
 * work on localhost, production and Vercel preview deployments alike. /next/preview turns on
 * Next.js draft mode (signed-in users only) and redirects to the post.
 */
const previewPath = (slug: unknown) =>
  typeof slug === 'string' && slug
    ? `/next/preview/?path=${encodeURIComponent(`/blog/${slug}/`)}`
    : null;

/** The legacy reading time no longer applies once the body is edited. */
const dropStaleReadingTime: CollectionBeforeChangeHook = ({
  data,
  originalDoc,
  req,
}) => {
  if (
    isLegacyImport(req) ||
    !originalDoc?.legacyReadingTime ||
    !('content' in data)
  )
    return data;
  if (JSON.stringify(data.content) !== JSON.stringify(originalDoc.content)) {
    data.legacyReadingTime = null;
  }
  return data;
};

/**
 * Restoring a version as an editor keeps the post's current `author` and `createdBy`. Only
 * admins may write them (field access), and on restore Payload drops a field the user may not
 * write instead of keeping the stored value: the restore would then fail ("Author" is
 * required) or clear `createdBy`. Collection hooks run after that field access check.
 */
const keepAdminFieldsOnRestore: CollectionBeforeChangeHook = ({
  data,
  originalDoc,
  req,
}) => {
  if (!req.context?.isRestoringVersion || !req.user || isAdminUser(req.user)) {
    return data;
  }
  for (const field of ['author', 'createdBy'] as const) {
    if (data[field] === undefined && originalDoc?.[field] !== undefined) {
      data[field] = originalDoc[field];
    }
  }
  return data;
};

export const Posts: CollectionConfig = {
  slug: 'posts',
  admin: {
    useAsTitle: 'title',
    defaultColumns: ['title', '_status', 'publishedDate', 'category', 'author'],
    listSearchableFields: ['title', 'slug', 'tags'],
    description:
      'Drafts save automatically. Admins create posts and choose their author; editors edit the posts whose author is linked to them (Users → Author) and save drafts. Admins publish: Publish makes a post live; Schedule Publish (next to Publish) does it later.',
    livePreview: {
      url: ({ data }) => previewPath(data?.slug) ?? '',
    },
    preview: (doc) => previewPath(doc?.slug),
  },
  defaultSort: '-publishedDate',
  access: {
    read: authenticatedOrPublished,
    // Admins only (a duplicate is a create too): an admin creates the draft and assigns the
    // author linked to the editor who writes it.
    create: admins,
    // Admins: any post. Editors: posts whose author is linked to them (Users → Author), and
    // never to publish (src/lib/publishing.ts).
    update: publishingForAdminsOnly(adminsOrLinkedAuthor('author')),
    delete: admins,
    readVersions: authenticated,
  },
  hooks: {
    beforeOperation: [onlyAdminsPublish],
    beforeChange: [
      setCreatedBy,
      keepAdminFieldsOnRestore,
      dropStaleReadingTime,
    ],
    afterChange: [revalidatePostAfterChange],
    afterDelete: [revalidateAfterDelete],
  },
  versions: {
    drafts: {
      autosave: { interval: 800 },
      schedulePublish: true,
    },
    maxPerDoc: 50,
  },
  fields: [
    // Main column: title, subtitle, body.
    {
      name: 'title',
      type: 'text',
      required: true,
      admin: {
        description:
          'The headline, at least 12 characters. Shown on the post, its card and in search results.',
      },
      validate: (value: unknown, { req }: { req: PayloadRequest }) => {
        if (isLegacyImport(req)) return true;
        if (typeof value !== 'string' || value.trim().length < 12) {
          return 'The title must be at least 12 characters long.';
        }
        return true;
      },
    },
    {
      name: 'subtitle',
      type: 'text',
      admin: {
        description:
          'Optional. Kept from the old blog; not shown on the site at the moment.',
      },
    },
    {
      name: 'content',
      type: 'richText',
      admin: {
        description:
          'The post body. Type “/” or click “+” at the start of a line to add images, videos, code, tables or raw HTML.',
      },
      editor: lexicalEditor({
        features: ({ defaultFeatures }) => [
          // Internal links: posts, authors and categories only (rendered as their public
          // URL by the post renderer); never users or media.
          // No checklist: the site renders it as a plain list (the checked state is lost).
          ...defaultFeatures.filter(
            (feature) => feature.key !== 'link' && feature.key !== 'checklist'
          ),
          LinkFeature({ enabledCollections: [...LINKABLE_COLLECTIONS] }),
          FixedToolbarFeature(),
          BlocksFeature({ blocks: postBlocks }),
        ],
      }),
    },
    // Sidebar: URL, date, classification, image.
    {
      name: 'slug',
      type: 'text',
      unique: true,
      index: true,
      required: true,
      admin: {
        position: 'sidebar',
        description:
          'Becomes the URL: blog.xmartlabs.com/blog/<slug>/. Follows the title until the post is first published, unless you type your own. Changing it on a published post breaks old links.',
      },
      hooks: { beforeValidate: [slugFromTitle] },
    },
    {
      name: 'publishedDate',
      type: 'date',
      required: true,
      defaultValue: () => toNoonUTC(new Date().toISOString()),
      admin: {
        position: 'sidebar',
        date: { pickerAppearance: 'dayOnly', displayFormat: 'MMMM d, yyyy' },
        description:
          'The date shown on the post; lists are sorted by it. Defaults to today. It doesn’t publish anything: to publish later, an admin uses Schedule Publish next to Publish.',
      },
      hooks: { beforeValidate: [dateAtNoonUTC] },
    },
    {
      name: 'category',
      type: 'relationship',
      relationTo: 'categories',
      required: true,
      admin: {
        position: 'sidebar',
        description:
          'Shown above the title; the post also appears on that category’s page.',
      },
    },
    {
      name: 'author',
      type: 'relationship',
      relationTo: 'authors',
      required: true,
      // No default: the admin creating the post picks the blogger's author on purpose (a
      // preselected admin's own author would be easy to leave by mistake). It decides who
      // can edit the post, so only admins set or change it.
      access: {
        create: adminsField,
        update: adminsField,
      },
      admin: {
        position: 'sidebar',
        description:
          'Who wrote the post. The user linked to this author (Users → Author) can edit it, so link the blogger’s user first. Only admins change it; new authors are added under Authors.',
      },
    },
    createdByField(
      'The user who created the post. For information only: editors edit the posts whose author is linked to them. Set automatically; admins can change it.'
    ),
    {
      name: 'tags',
      type: 'text',
      hasMany: true,
      admin: {
        position: 'sidebar',
        description:
          '1–5 short lowercase topics, e.g. ios, machine-learning. Press Enter after each tag.',
      },
      validate: (value: unknown, { req }: { req: PayloadRequest }) => {
        if (isLegacyImport(req)) return true;
        const count = Array.isArray(value) ? value.length : 0;
        if (count < 1 || count > 5) return 'Add between 1 and 5 tags.';
        return true;
      },
    },
    {
      name: 'featured',
      type: 'checkbox',
      defaultValue: false,
      admin: {
        position: 'sidebar',
        description:
          'Kept from the old blog; not used by the site at the moment.',
      },
    },
    {
      name: 'thumbnail',
      type: 'upload',
      relationTo: 'media',
      admin: {
        position: 'sidebar',
        description:
          'Post image: the hero on the post page (about 820 px wide) and the card in post lists (cropped to 16:9). Upload a 16:9 image, at least 1600×900 px, and set its focal point so crops keep the important part.',
      },
    },
    {
      name: 'thumbnailUrl',
      label: 'Thumbnail URL (legacy)',
      type: 'text',
      admin: {
        position: 'sidebar',
        description:
          'Old posts only: the image path, e.g. /images/foo.png. An uploaded thumbnail takes precedence.',
        // Only imported posts have one; new posts upload a thumbnail instead.
        condition: (data) => Boolean(data?.thumbnailUrl),
      },
      validate: (value: unknown, { req }: { req: PayloadRequest }) => {
        if (isLegacyImport(req)) return true;
        if (value === null || value === undefined || value === '') return true;
        if (!isValidThumbnailUrl(value)) {
          return 'Enter an image path like /images/foo.png or an http(s) URL.';
        }
        return true;
      },
    },
    {
      name: 'legacyReadingTime',
      type: 'text',
      admin: {
        position: 'sidebar',
        readOnly: true,
        description:
          'Imported posts: the "N min read" the old site showed. Cleared when the body changes.',
        condition: (data) => Boolean(data?.legacyReadingTime),
      },
    },
    {
      // Imported posts only: the old Markdown file name. Same-day posts and the "more blogs"
      // cards follow the old file order.
      name: 'legacySourceFile',
      type: 'text',
      index: true,
      admin: { hidden: true },
    },
    {
      // Imported posts only: `updatedAt` of the version the content import wrote. A newer
      // version means the post was edited in the CMS, so a re-run of the import skips it
      // (src/migration/import-content.ts). Written by the import only.
      name: 'legacyImportedAt',
      type: 'date',
      access: { create: () => false, update: () => false },
      admin: { hidden: true },
    },
  ],
};
