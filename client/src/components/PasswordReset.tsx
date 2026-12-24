import { useState, type FormEvent } from 'react';
import { api, ApiError, errorMessage } from '../api';

// Asks for the account's email. The server answers the same way whether or not
// an account uses it, so the confirmation text must not claim that one does.
export function ForgotPasswordForm({
  onBack,
  backLabel = 'Back to log in',
}: {
  onBack: () => void;
  backLabel?: string;
}) {
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!email.trim()) {
      setError('Email is required.');
      return;
    }
    setBusy(true);
    try {
      await api.requestPasswordReset(email);
      setSentTo(email);
    } catch (err) {
      setError(errorMessage(err, 'Could not request a reset link.'));
    } finally {
      setBusy(false);
    }
  };

  const back = (
    <button type="button" className="link" onClick={onBack}>
      {backLabel}
    </button>
  );

  if (sentTo !== null) {
    return (
      <main className="auth">
        <h2>Check your email</h2>
        <p>If an account uses {sentTo}, a link to reset its password is on the way.</p>
        {back}
      </main>
    );
  }
  return (
    <form className="auth" onSubmit={submit}>
      <h2>Reset your password</h2>
      <input
        placeholder="email"
        type="email"
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        autoComplete="email"
      />
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" disabled={busy}>
        Send reset link
      </button>
      {back}
    </form>
  );
}

export function ResetPasswordPage({ token, onDone }: { token: string; onDone: () => void }) {
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [invalidLink, setInvalidLink] = useState(!token);
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!newPassword.trim()) {
      setError('New password is required.');
      return;
    }
    if (newPassword !== confirmation) {
      setError('New passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      await api.resetPassword({ token, newPassword });
      onDone();
    } catch (err) {
      // The password is not blank, so a 400 can only mean a bad token.
      if (err instanceof ApiError && err.status === 400) setInvalidLink(true);
      else setError(errorMessage(err, 'Could not reset your password.'));
    } finally {
      setBusy(false);
    }
  };

  if (requesting) return <ForgotPasswordForm onBack={onDone} backLabel="Continue to Ember" />;
  if (invalidLink) {
    return (
      <main className="auth">
        <h2>This link does not work</h2>
        <p>It has expired, was already used, or was replaced by a newer one.</p>
        <button type="button" onClick={() => setRequesting(true)}>
          Request another link
        </button>
      </main>
    );
  }
  return (
    <form className="auth" onSubmit={submit}>
      <h2>Choose a new password</h2>
      <input
        placeholder="new password"
        type="password"
        value={newPassword}
        onChange={(event) => setNewPassword(event.target.value)}
        autoComplete="new-password"
      />
      <input
        placeholder="confirm new password"
        type="password"
        value={confirmation}
        onChange={(event) => setConfirmation(event.target.value)}
        autoComplete="new-password"
      />
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" disabled={busy}>
        Save and log in
      </button>
    </form>
  );
}
