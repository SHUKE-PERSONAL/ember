import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import {
  activationDeliveryMessage,
  api,
  ApiError,
  errorMessage,
  onSignedOut,
  type RegisteredUser,
  type User,
} from '../api';
import { clearDrafts } from '../lib/drafts';
import { ForgotPasswordForm } from './PasswordReset';

interface AuthContextValue {
  user: User | null;
  showAuth: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({
  user,
  showAuth,
  children,
}: AuthContextValue & { children: ReactNode }) {
  return (
    <AuthContext.Provider value={{ user, showAuth }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthGate');
  return context;
}

// Resolves the current user via /api/me, keeps the existing auth form and
// activation flow, and lets callers choose between auth and public browsing.
export function AuthGate({
  children,
  unauthenticated,
}: {
  children: (
    user: User | null,
    logout: () => void,
    onUserChange: (user: User) => void,
  ) => ReactNode;
  unauthenticated?: (showAuth: () => void, browse: () => void) => ReactNode;
}) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [showAuth, setShowAuth] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [activationPending, setActivationPending] = useState(false);
  const [activationDelivery, setActivationDelivery] = useState<RegisteredUser['emailDelivery'] | null>(null);

  const openAuth = useCallback(() => setShowAuth(true), []);
  const browse = useCallback(() => {
    setShowAuth(false);
    setBrowsing(true);
  }, []);

  useEffect(() => {
    api.me()
      .then(setUser)
      .catch(() => setUser(null))
      .finally(() => setLoading(false));
  }, []);

  // `ended` tells a session that ended by itself from a logout.
  const showSignedOut = useCallback((ended: boolean) => {
    setUser(null);
    setSessionEnded(ended);
    setShowAuth(false);
    setBrowsing(true);
    setActivationPending(false);
    setActivationDelivery(null);
  }, []);

  const logout = useCallback(() => {
    // The page signs out even when the request fails.
    api.logout().catch(() => {}).finally(() => {
      clearDrafts();
      showSignedOut(false);
    });
  }, [showSignedOut]);

  // Only while signed in: a visitor's first 401 must not skip the welcome screen.
  useEffect(() => (user ? onSignedOut(() => showSignedOut(true)) : undefined), [user, showSignedOut]);

  if (loading) return <p className="muted">Loading…</p>;

  const authForm = (
    <AuthForm
      onAuthed={(authenticated) => {
        setActivationPending(false);
        setUser(authenticated);
      }}
      onRegistered={(registered) => {
        setActivationPending(!registered.emailVerifiedAt);
        setActivationDelivery(registered.emailDelivery);
        setUser(registered);
      }}
      onBrowse={browse}
    />
  );

  let view: ReactNode;
  if (!user && showAuth) {
    view = authForm;
  } else if (!user && !browsing) {
    view = unauthenticated ? unauthenticated(openAuth, browse) : authForm;
  } else if (user && activationPending && !user.emailVerifiedAt) {
    view = (
      <ActivationPending
        user={user}
        emailDelivery={activationDelivery ?? 'sent'}
        logout={logout}
        onUserChange={setUser}
      />
    );
  } else {
    view = (
      <AuthProvider user={user} showAuth={openAuth}>
        {children(user, logout, setUser)}
      </AuthProvider>
    );
  }
  return (
    <>
      {!user && sessionEnded && (
        <p className="session-ended" role="status">Your session ended. Log in to continue.</p>
      )}
      {view}
    </>
  );
}

function ActivationPending({
  user,
  emailDelivery: registrationDelivery,
  logout,
  onUserChange,
}: {
  user: User;
  emailDelivery: RegisteredUser['emailDelivery'];
  logout: () => void;
  onUserChange: (user: User) => void;
}) {
  const [emailDelivery, setEmailDelivery] = useState(registrationDelivery);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const resend = async () => {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const response = await api.resendActivation();
      if (response.emailDelivery === 'not-needed') {
        onUserChange(response);
        return;
      }
      setEmailDelivery(response.emailDelivery);
      setMessage(activationDeliveryMessage(response.emailDelivery));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'could not resend activation email');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="auth">
      <h2>Check your email</h2>
      <p>{activationDeliveryMessage(emailDelivery, user.email)}</p>
      {message && <p className="muted">{message}</p>}
      {error && <p className="error">{error}</p>}
      <button type="button" onClick={resend} disabled={busy}>
        Resend activation email
      </button>
      <button type="button" className="link" onClick={logout}>
        Log out
      </button>
    </main>
  );
}

// Creates the account. When only its activation mail failed, the account exists
// and the server has signed the user in, so load it instead of failing. Match the
// server's text too: a 503 from a proxy does not mean that an account exists.
async function register(body: Parameters<typeof api.register>[0]): Promise<RegisteredUser> {
  try {
    return await api.register(body);
  } catch (err) {
    if (
      !(err instanceof ApiError) ||
      err.status !== 503 ||
      err.message !== 'activation email unavailable'
    ) {
      throw err;
    }
    try {
      return { ...(await api.me()), emailDelivery: 'failed' };
    } catch {
      throw new ApiError(
        err.status,
        `${activationDeliveryMessage('failed')} Log in to resend it.`,
        err.body,
      );
    }
  }
}

export function AuthForm({
  onAuthed,
  onRegistered,
  onBrowse,
}: {
  onAuthed: (u: User) => void;
  onRegistered?: (u: RegisteredUser) => void;
  onBrowse?: () => void;
}) {
  const [mode, setMode] = useState<'login' | 'register' | 'forgot'>('login');
  const [handle, setHandle] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'register') {
        const registered = await register({ handle, email, password });
        if (onRegistered) onRegistered(registered);
        else onAuthed(registered);
      } else {
        const authenticated = await api.login({ identifier, password });
        onAuthed(authenticated);
      }
    } catch (err) {
      setError(errorMessage(err, 'something went wrong'));
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'forgot') return <ForgotPasswordForm onBack={() => setMode('login')} />;

  return (
    <form className="auth" onSubmit={submit}>
      <h2>{mode === 'login' ? 'Log in' : 'Create account'}</h2>
      {mode === 'register' && (
        <input
          placeholder="handle"
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
          autoComplete="username"
        />
      )}
      <input
        placeholder={mode === 'login' ? 'email or handle' : 'email'}
        type={mode === 'login' ? 'text' : 'email'}
        value={mode === 'login' ? identifier : email}
        onChange={(e) =>
          mode === 'login' ? setIdentifier(e.target.value) : setEmail(e.target.value)
        }
        autoComplete={mode === 'login' ? 'username' : 'email'}
      />
      <input
        placeholder="password"
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
      />
      {error && <p className="error">{error}</p>}
      <button type="submit" disabled={busy}>
        {mode === 'login' ? 'Log in' : 'Sign up'}
      </button>
      <button
        type="button"
        className="link"
        onClick={() => {
          setMode(mode === 'login' ? 'register' : 'login');
          setError(null);
        }}
      >
        {mode === 'login' ? 'Need an account? Register' : 'Have an account? Log in'}
      </button>
      {mode === 'login' && (
        <button
          type="button"
          className="link"
          onClick={() => {
            setMode('forgot');
            setError(null);
          }}
        >
          Forgot password?
        </button>
      )}
      {onBrowse && (
        <button type="button" className="link" onClick={onBrowse}>
          Browse without an account
        </button>
      )}
    </form>
  );
}
