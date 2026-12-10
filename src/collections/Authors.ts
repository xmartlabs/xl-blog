import type { CollectionConfig, PayloadRequest } from 'payload';

import { blockDeleteIfUsedByPosts } from '../lib/delete-guards';
import { authorPathSegment } from '../lib/post-utils';
import {
  revalidateAfterChange,
  revalidateAfterDelete,
} from '../lib/revalidate';
import { admins, adminsOrOwner, anyone, authenticated } from '../access';
import { createdByField, setCreatedBy } from '../lib/created-by';

/**
 * Author pages live at /authors/<authorPathSegment(slug)>/ (kebab case), so two slugs that
 * kebab-case alike (`jane-doe`, `janeDoe`) would share one page. The `unique` index only
 * covers the raw value; this rejects a slug whose page segment is empty or already taken by
 * another author. Slugs are not re-normalized: legacy ids like `mtnBarreto` save unchanged.
 * Skipped for the content import (`legacyImport`).
 */
export const validateAuthorSlug = async (
  value: unknown,
  { id, req }: { id?: number | string; req: PayloadRequest }
): Promise<true | string> => {
  if (req.context?.legacyImport) return true;
  if (typeof value !== 'string' || !value.trim()) return 'Enter a slug.';
  const segment = authorPathSegment(value);
  if (!segment) {
    return 'The slug needs at least one letter or digit, e.g. jane-doe.';
  }
  const { docs } = await req.payload.find({
    collection: 'authors',
    ...(id !== undefined ? { where: { id: { not_equals: id } } } : {}),
    select: { slug: true },
    depth: 0,
    pagination: false,
    req,
  });
  const clash = docs.find(
    (author) =>
      typeof author.slug === 'string' &&
      authorPathSegment(author.slug) === segment
  );
  if (clash) {
    return `Another author (${clash.slug}) already uses the page /authors/${segment}/. Choose a different slug.`;
  }
  return true;
};

export const Authors: CollectionConfig = {
  slug: 'authors',
  admin: {
    useAsTitle: 'name',
    defaultColumns: ['name', 'slug', 'profileUrl'],
    listSearchableFields: ['name', 'slug'],
    description:
      'The people shown as post authors. An author doesn’t need a user account; admins can link one to a user (Users → Author) so new posts preselect it and that user can edit it and its posts.',
  },
  defaultSort: 'name',
  access: {
    read: anyone,
    create: authenticated,
    // Admins: any author. Editors: authors they created, and the one linked to them.
    update: adminsOrOwner('id'),
    delete: admins,
  },
  hooks: {
    beforeChange: [setCreatedBy],
    beforeDelete: [blockDeleteIfUsedByPosts('author', 'author')],
    afterChange: [revalidateAfterChange],
    afterDelete: [revalidateAfterDelete],
  },
  fields: [
    {
      name: 'name',
      type: 'text',
      required: true,
      admin: { description: 'Full name, as shown on posts.' },
    },
    {
      name: 'slug',
      type: 'text',
      required: true,
      unique: true,
      index: true,
      validate: validateAuthorSlug,
      admin: {
        description:
          'Used in /authors/<slug>/, e.g. jane-doe. Legacy ids (e.g. mtnBarreto) are kept as-is.',
      },
    },
    {
      name: 'image',
      type: 'upload',
      relationTo: 'media',
      admin: {
        description:
          'Profile picture, square (shown small next to the author name).',
      },
    },
    {
      name: 'imageUrl',
      label: 'Image URL (legacy)',
      type: 'text',
      admin: {
        description:
          'Old authors only: picture path, e.g. /images/members/foo.jpg. An uploaded image takes precedence.',
        // Only imported authors have one; new authors upload an image instead.
        condition: (data) => Boolean(data?.imageUrl),
      },
    },
    {
      name: 'profileUrl',
      label: 'Profile URL',
      type: 'text',
      admin: {
        description:
          'Link on the author name on posts, e.g. a LinkedIn or GitHub profile.',
      },
    },
    createdByField(
      'The user who created this author. They can edit it (as can the user linked to it). Set automatically; admins can change it.'
    ),
    {
      name: 'github',
      type: 'text',
      admin: {
        description: 'Kept from the old blog; not shown on the site.',
      },
    },
    {
      name: 'twitter',
      type: 'text',
      admin: {
        description: 'Kept from the old blog; not shown on the site.',
      },
    },
  ],
};
