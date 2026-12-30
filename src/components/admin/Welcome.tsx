import type { Payload, PayloadRequest } from 'payload';
import React from 'react';

import { isAdminUser } from '../../access';
import { authorIdOfUser } from '../../lib/linked-author';

type Step = { title: string; text: string };

/** Step 1 depends on the role: only admins create posts. */
const WRITE: Record<'admin' | 'editor', Step> = {
  admin: {
    title: 'Create and assign',
    text: 'Posts → New post. Add a title and choose the blogger’s author: the user linked to that author (Users → Author) can then edit the post. Link the blogger’s user first. Only admins create posts and change their author.',
  },
  editor: {
    title: 'Write',
    text: 'An admin links your user to your author profile, then creates your post with that author. Open it from Your posts and add a title, category, 1–5 tags, a 16:9 thumbnail and the body. In the body, type “/” or click “+” to add images, videos, code or tables.',
  },
};

const STEPS: Step[] = [
  {
    title: 'Preview',
    text: 'Drafts save automatically. Open the Live Preview tab to see the post next to the editor as you type. Only signed-in users can see drafts.',
  },
  {
    title: 'Publish or schedule',
    text: 'Admins publish: Publish makes the post live within seconds; to publish later, open the menu next to Publish and choose Schedule Publish. Editors: when the draft is ready, ask an admin to publish it.',
  },
  {
    title: 'Update',
    text: 'Edit a published post: your changes are saved as a draft, and the live post changes when an admin publishes them. Unpublish (admins) takes it down.',
  },
];

/**
 * Welcome panel above the admin dashboard (admin.components.beforeDashboard): how a post goes
 * from draft to live, a "New post" button (admins only: editors can't create posts) and a link
 * to the blog.
 */
export const Welcome = ({
  payload,
  user,
}: {
  payload: Payload;
  user?: PayloadRequest['user'];
}) => {
  const adminRoute = payload.config.routes.admin;
  const isAdmin = isAdminUser(user ?? null);
  // Editors: the posts of their linked author (the ones they can edit), if any.
  const authorId = isAdmin ? undefined : authorIdOfUser(user);
  const steps = [WRITE[isAdmin ? 'admin' : 'editor'], ...STEPS];
  const name =
    user && 'name' in user && typeof user.name === 'string' && user.name.trim()
      ? user.name.trim().split(/\s+/)[0]
      : null;

  return (
    <section className="xl-welcome" aria-labelledby="xl-welcome-title">
      <div className="xl-welcome__header">
        <div>
          <h2 id="xl-welcome-title" className="xl-welcome__title">
            {name ? `Welcome, ${name}!` : 'Welcome to the Xmartlabs Blog'}
          </h2>
          <p className="xl-welcome__intro">
            From idea to published post in four steps.
          </p>
          {!isAdmin && authorId === undefined ? (
            <p className="xl-welcome__notice" role="status">
              Your user isn’t linked to an author profile yet, so there are no
              posts for you to edit. Ask an admin to link it (Users → Author)
              and to create your post.
            </p>
          ) : null}
        </div>
        <div className="xl-welcome__actions">
          {isAdmin ? (
            <a
              href={`${adminRoute}/collections/posts/create`}
              className="btn btn--style-primary btn--size-medium xl-welcome__new"
            >
              New post
            </a>
          ) : authorId !== undefined ? (
            <a
              href={`${adminRoute}/collections/posts/?where[author][equals]=${encodeURIComponent(authorId)}`}
              className="btn btn--style-primary btn--size-medium xl-welcome__new"
            >
              Your posts
            </a>
          ) : null}
          <a
            href="/"
            target="_blank"
            rel="noreferrer"
            className="btn btn--style-secondary btn--size-medium"
          >
            View the blog ↗
          </a>
        </div>
      </div>
      <ol className="xl-welcome__steps">
        {steps.map((step, index) => (
          <li key={step.title} className="xl-welcome__step">
            <span className="xl-welcome__number" aria-hidden="true">
              {index + 1}
            </span>
            <div>
              <h3 className="xl-welcome__step-title">{step.title}</h3>
              <p className="xl-welcome__step-text">{step.text}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
};
