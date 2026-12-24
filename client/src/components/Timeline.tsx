import { useEffect, useState, forwardRef, useImperativeHandle } from 'react';
import { api, type Post } from '../api';
import { withoutPost } from '../lib/withoutPost';
import { useAuth } from './AuthGate';
import { PostItem } from './PostItem';

export interface TimelineHandle {
  // Prepend a just-created post so it appears immediately (#3 AC).
  prepend: (post: Post) => void;
}

type View = 'following' | 'everyone';

const views: { id: View; label: string }[] = [
  { id: 'following', label: 'Following' },
  { id: 'everyone', label: 'Everyone' },
];

// Home timeline. Signed-in users switch between their own and followed authors'
// posts and everyone's; visitors always see everyone's. `ref` reaches the open view.
export const Timeline = forwardRef<TimelineHandle>(function Timeline(_props, ref) {
  const { user } = useAuth();
  const [view, setView] = useState<View>('following');
  const showEveryone = () => setView('everyone');

  return (
    <>
      {user && (
        <div className="timeline-views" role="group" aria-label="Timeline view">
          {views.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="link"
              aria-pressed={view === id}
              onClick={() => setView(id)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {/* The key remounts the list for another view or viewer, so a late
          response for the previous one cannot reach it. */}
      <PostList
        key={`${user?.id ?? ''}:${view}`}
        ref={ref}
        load={view === 'everyone' ? api.everyoneTimeline : api.timeline}
        onShowEveryone={user && view === 'following' ? showEveryone : undefined}
      />
    </>
  );
});

// One view of the timeline, newest first, cursor-paginated. `load` is fixed for
// the life of the component. `onShowEveryone` is set when an empty list should
// point to everyone's posts.
const PostList = forwardRef<TimelineHandle, {
  load: typeof api.timeline;
  onShowEveryone?: () => void;
}>(function PostList({ load, onShowEveryone }, ref) {
  const [posts, setPosts] = useState<Post[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  useImperativeHandle(ref, () => ({
    prepend: (post) => setPosts((prev) => [post, ...prev]),
  }));

  useEffect(() => {
    load()
      .then((t) => {
        // Keep a post prepended while this page was loading.
        setPosts((prev) => [
          ...prev,
          ...t.posts.filter((post) => !prev.some(({ id }) => id === post.id)),
        ]);
        setNextCursor(t.nextCursor);
      })
      .catch(() => setLoadError('could not load timeline'))
      .finally(() => setLoading(false));
  }, [load]);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const t = await load(nextCursor);
      setPosts((prev) => [...prev, ...t.posts]);
      setNextCursor(t.nextCursor);
    } catch {
      setLoadMoreError('could not load more');
    } finally {
      setLoadingMore(false);
    }
  };

  const removePost = (id: string) => setPosts((current) => withoutPost(current, id));

  if (loading) return <p className="muted">Loading timeline…</p>;
  if (loadError) return <p className="error">{loadError}</p>;
  if (posts.length === 0 && !nextCursor) {
    if (onShowEveryone) {
      return (
        <div className="muted empty">
          <p>Nothing here yet. Posts by you and the people you follow appear here.</p>
          <button type="button" onClick={onShowEveryone}>See everyone’s posts</button>
        </div>
      );
    }
    return <p className="muted empty">Nothing here yet. Write the first post.</p>;
  }

  return (
    <div className="timeline">
      {posts.map((p) => (
        <PostItem key={p.id} post={p} onDeleted={removePost} />
      ))}
      {loadMoreError && <p className="error">{loadMoreError}</p>}
      {nextCursor && (
        <button type="button" className="load-more" onClick={loadMore} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}
    </div>
  );
});
