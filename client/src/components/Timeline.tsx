import { useEffect, useState, forwardRef, useImperativeHandle } from 'react';
import { api, type Post } from '../api';
import { withoutPost } from '../lib/withoutPost';
import { PostItem } from './PostItem';

export interface TimelineHandle {
  // Prepend a just-created post so it appears immediately (#3 AC).
  prepend: (post: Post) => void;
}

// Home timeline: self + followed authors, newest first, cursor-paginated.
export const Timeline = forwardRef<TimelineHandle>(function Timeline(_props, ref) {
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
    api.timeline()
      .then((t) => {
        setPosts(t.posts);
        setNextCursor(t.nextCursor);
      })
      .catch(() => setLoadError('could not load timeline'))
      .finally(() => setLoading(false));
  }, []);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const t = await api.timeline(nextCursor);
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
