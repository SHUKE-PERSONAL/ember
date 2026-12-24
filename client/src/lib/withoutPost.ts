import type { Post } from '../api';

// Applies a deletion to loaded posts the way the server does: the post and its
// reposts go, and replies to it stay as standalone posts.
export function withoutPost(posts: Post[], id: string): Post[] {
  const detach = <T extends Pick<Post, 'replyToId' | 'replyTo'>>(item: T): T =>
    item.replyToId === id ? { ...item, replyToId: null, replyTo: null } : item;

  return posts
    .filter((post) => post.id !== id && post.repostOfId !== id)
    .map((post) => detach(post.repostOf ? { ...post, repostOf: detach(post.repostOf) } : post));
}
