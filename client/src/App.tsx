import { useEffect, useRef, useState } from 'react';
import { api, ApiError, type User } from './api';
import { AuthGate, useAuth } from './components/AuthGate';
import { Compose } from './components/Compose';
import { Profile } from './components/Profile';
import { PostDetail } from './components/PostDetail';
import { Timeline, type TimelineHandle } from './components/Timeline';
import { Search } from './components/Search';
import { Topic } from './components/Topic';
import { Messages } from './components/Messages';
import { ResetPasswordPage } from './components/PasswordReset';
import { Settings } from './components/Settings';
import { WelcomeScreen } from './components/WelcomeScreen';
import './styles.css';

export default function App() {
  const confirmation = getConfirmationRoute(window.location);
  if (confirmation) {
    return <ConfirmationPage kind={confirmation.kind} token={confirmation.token} />;
  }
  if (/^\/reset-password\/?$/.test(window.location.pathname)) return <ResetPasswordRoute />;
  return <AuthenticatedApp />;
}

function ResetPasswordRoute() {
  const [token] = useState(() => new URLSearchParams(window.location.search).get('token') ?? '');
  const [continueToApp, setContinueToApp] = useState(false);

  if (continueToApp) return <AuthenticatedApp />;
  return (
    <ResetPasswordPage
      token={token}
      onDone={() => {
        window.history.replaceState({}, '', '/');
        setContinueToApp(true);
      }}
    />
  );
}

function AuthenticatedApp() {
  const { pathname } = window.location;
  const messageRoute = getMessageHandle(pathname);
  const settingsRoute = isSettingsPath(pathname);
  const rootLanding = /^\/?$/.test(pathname);

  return (
    <AuthGate
      unauthenticated={(showAuth, browse) => {
        if (settingsRoute) {
          return <AuthPromptRedirect onRedirect={showAuth} message="Log in to use Settings…" />;
        }
        if (messageRoute !== undefined) {
          return <AuthPromptRedirect onRedirect={showAuth} message="Log in to use Messages…" />;
        }
        if (rootLanding) return <WelcomeScreen onBrowse={browse} />;
        // Public post, profile, topic, and search routes enter AppShell directly.
        return <AuthPromptRedirect onRedirect={browse} message="Loading…" />;
      }}
    >
      {(user, logout, onUserChange) => (
        <AppShell user={user} logout={logout} onUserChange={onUserChange} />
      )}
    </AuthGate>
  );
}

function AuthPromptRedirect({
  onRedirect,
  message,
}: {
  onRedirect: () => void;
  message: string;
}) {
  useEffect(() => {
    onRedirect();
  }, [onRedirect]);
  return <p className="muted">{message}</p>;
}

function AppShell({
  user,
  logout,
  onUserChange,
}: {
  user: User | null;
  logout: () => void;
  onUserChange: (user: User) => void;
}) {
  const timeline = useRef<TimelineHandle>(null);
  const { showAuth } = useAuth();
  const profileHandle = getProfileHandle(window.location.pathname);
  const postId = getPostId(window.location.pathname);
  const topicTag = getTopicTag(window.location.pathname);
  const searchQuery = getSearchQuery(window.location);
  const messageHandle = getMessageHandle(window.location.pathname);
  const settingsRoute = isSettingsPath(window.location.pathname);

  if (messageHandle !== undefined && !user) {
    return <AuthPromptRedirect onRedirect={showAuth} message="Log in to use Messages…" />;
  }
  if (settingsRoute) {
    if (!user) return <AuthPromptRedirect onRedirect={showAuth} message="Log in to use Settings…" />;
    return <Settings user={user} logout={logout} />;
  }
  if (profileHandle) return <Profile handle={profileHandle} user={user} logout={logout} />;
  if (postId) {
    return <PostDetail id={postId} user={user} logout={logout} onUserChange={onUserChange} />;
  }
  if (topicTag) return <Topic tag={topicTag} user={user} logout={logout} />;
  if (searchQuery !== null) return <Search query={searchQuery} user={user} logout={logout} />;
  if (messageHandle !== undefined) {
    return <Messages handle={messageHandle} user={user!} logout={logout} />;
  }

  return (
    <main className="app">
      <header className="topbar">
        <h1>Ember</h1>
        <div className="who">
          <a href="/search">Search</a>
          <MessagesLink key={user?.id} signedIn={user !== null} />
          {user ? (
            <>
              <a href="/settings">Settings</a>
              <a className="handle profile-link" href={`/@${encodeURIComponent(user.handle)}`}>
                @{user.handle}
              </a>
              <button type="button" className="link" onClick={logout}>
                Log out
              </button>
            </>
          ) : (
            <button type="button" className="link" onClick={showAuth}>
              Log in
            </button>
          )}
        </div>
      </header>
      {user && (
        <Compose
          user={user}
          onPosted={(post) => timeline.current?.prepend(post)}
          onUserChange={onUserChange}
        />
      )}
      <Timeline ref={timeline} />
    </main>
  );
}

// Reads the unread total once per mount; the caller keys it by user so logging
// out drops the count. The count is a hint, so a failed request shows no error.
function MessagesLink({ signedIn }: { signedIn: boolean }) {
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    if (!signedIn) return;
    let active = true;
    api.messages()
      .then(({ conversations }) => {
        if (active) setUnread(conversations.reduce((total, { unreadCount }) => total + unreadCount, 0));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [signedIn]);

  return <a href="/messages">{unread > 0 ? `Messages (${unread})` : 'Messages'}</a>;
}

// Activates the account. Links are single-use, so opening one again fails even
// though the email is verified; a verified signed-in user counts as success.
async function activate(token: string): Promise<User> {
  try {
    return await api.activate(token);
  } catch (err) {
    const current = await api.me().catch(() => null);
    if (current?.emailVerifiedAt) return current;
    throw err;
  }
}

function ConfirmationPage({
  kind,
  token,
}: {
  kind: 'activation' | 'email-change';
  token: string;
}) {
  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [continueToApp, setContinueToApp] = useState(false);

  useEffect(() => {
    let mounted = true;
    const confirmation = kind === 'activation'
      ? activate(token)
      : api.confirmEmailChange(token);
    confirmation
      .then((confirmedUser) => api.me().catch(() => confirmedUser))
      .then(() => {
        if (mounted) setStatus('success');
      })
      .catch((err) => {
        if (!mounted) return;
        setError(
          err instanceof ApiError
            ? err.message
            : kind === 'activation'
              ? 'could not activate your email'
              : 'could not confirm your email change',
        );
        setStatus('error');
      });
    return () => {
      mounted = false;
    };
  }, [kind, token]);

  if (continueToApp) return <AuthenticatedApp />;
  return (
    <main className="auth">
      {status === 'loading' && (
        <p>{kind === 'activation' ? 'Activating your email…' : 'Confirming your email change…'}</p>
      )}
      {status === 'success' && (
        <>
          <h2>{kind === 'activation' ? 'Email verified' : 'Email change confirmed'}</h2>
          <p>
            {kind === 'activation'
              ? 'Your Ember account is ready.'
              : 'Your Ember account now uses the new email address.'}
          </p>
        </>
      )}
      {status === 'error' && (
        <>
          <h2>{kind === 'activation' ? 'Activation failed' : 'Email change failed'}</h2>
          <p className="error">{error}</p>
          {kind === 'activation' && <p>You can request a new link after logging in.</p>}
        </>
      )}
      {status !== 'loading' && (
        <button
          type="button"
          onClick={() => {
            window.history.replaceState({}, '', '/');
            setContinueToApp(true);
          }}
        >
          Continue to Ember
        </button>
      )}
    </main>
  );
}

function getConfirmationRoute(location: Location) {
  const token = new URLSearchParams(location.search).get('token') ?? '';
  if (/^\/activate\/?$/.test(location.pathname)) {
    return { kind: 'activation' as const, token };
  }
  if (/^\/confirm-email-change\/?$/.test(location.pathname)) {
    return { kind: 'email-change' as const, token };
  }
  return null;
}

function getPostId(pathname: string) {
  const match = pathname.match(/^\/posts\/([^/]+)\/?$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function getProfileHandle(pathname: string) {
  const match = pathname.match(/^\/@([^/]+)\/?$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function getTopicTag(pathname: string) {
  const match = pathname.match(/^\/topic\/([^/]+)\/?$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function getSearchQuery(location: Location) {
  if (!/^\/search\/?$/.test(location.pathname)) return null;
  return new URLSearchParams(location.search).get('q') ?? '';
}

function getMessageHandle(pathname: string): string | null | undefined {
  const match = pathname.match(/^\/messages(?:\/([^/]+))?\/?$/);
  if (!match) return undefined;
  if (!match[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function isSettingsPath(pathname: string) {
  return /^\/settings\/?$/.test(pathname);
}
