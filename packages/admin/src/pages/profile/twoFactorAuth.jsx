import { QRCodeSVG } from 'qrcode.react';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDispatch, useSelector } from 'react-redux';

import {
  cancelTwoFactorChallenge,
  confirmTwoFactorChallenge,
  getTwoFactorChallenge,
  recoverTwoFactorChallenge,
  startTwoFactorChallenge,
} from '../../services/user.js';

const CODE_PATTERN = /^\d{6}$/u;

export default function TwoFactorAuth() {
  const { t } = useTranslation();
  const dispatch = useDispatch();
  const user = useSelector((state) => state.user);
  const [challenge, setChallenge] = useState(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadingRecovery, setLoadingRecovery] = useState(true);
  const enabled = Boolean(user?.['2fa']);

  const refreshUser = useCallback(async () => {
    await dispatch.user.loadUserInfo();
  }, [dispatch]);

  const closeChallenge = useCallback(() => {
    setChallenge(null);
    setCode('');
    setError('');
    setNotice('');
  }, []);

  const loadRecovery = useCallback(async () => {
    try {
      const current = await getTwoFactorChallenge();

      if (current?.status === 'committed') {
        await refreshUser();
      }

      if (current?.challengeId && ['pending', 'consuming'].includes(current.status)) {
        if (current.status === 'consuming') {
          const recovered = await recoverTwoFactorChallenge(current.challengeId);
          setChallenge(recovered);
          if (recovered.status === 'committed') {
            setNotice(t('two factor change success'));
            await refreshUser();
          }
        } else {
          setChallenge(current);
        }
      }
    } catch {
      // A missing challenge is the normal state for a profile page without an
      // in-progress security operation.
    } finally {
      setLoadingRecovery(false);
    }
  }, [refreshUser, t]);

  useEffect(() => {
    // The recovery read is asynchronous and only updates after the API responds.
    // oxlint-disable-next-line react/set-state-in-effect
    loadRecovery();
  }, [loadRecovery]);

  const startOperation = async (operation) => {
    setBusy(true);
    setError('');
    setNotice('');

    try {
      const nextChallenge = await startTwoFactorChallenge(operation);
      setChallenge(nextChallenge);
      setCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (event) => {
    event.preventDefault();
    const normalizedCode = code.trim();

    if (!CODE_PATTERN.test(normalizedCode)) {
      setError(t('minimum 6 characters required'));
      return;
    }

    setBusy(true);
    setError('');

    try {
      const result = await confirmTwoFactorChallenge({
        challengeId: challenge.challengeId,
        code: normalizedCode,
        operation: challenge.operation,
      });
      setChallenge(result);
      setCode('');

      if (result.status === 'committed') {
        setNotice(t('two factor change success'));
        await refreshUser();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  const cancelChallenge = async () => {
    if (!window.confirm(t('cancel 2fa challenge confirm'))) {
      return;
    }

    setBusy(true);
    setError('');

    try {
      await cancelTwoFactorChallenge(challenge.challengeId);
      closeChallenge();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const operationTitle = () => {
    if (challenge?.operation === 'replace') return t('replace 2fa');
    if (challenge?.operation === 'disable') return t('disable 2fa');
    return t('enable 2fa');
  };

  if (loadingRecovery && !challenge) {
    return (
      <section id="two-factor-auth">
        <h3>{t('two factor auth')}</h3>
        <p>{t('loading')}</p>
      </section>
    );
  }

  if (challenge?.status === 'committed') {
    return (
      <section id="two-factor-auth">
        <h3>{t('two factor auth')}</h3>
        <output className="two-factor-success">{notice || t('two factor change success')}</output>
        <button className="btn primary" type="button" onClick={closeChallenge}>
          {t('done')}
        </button>
      </section>
    );
  }

  if (challenge) {
    const isProofOnly = challenge.operation === 'disable';

    return (
      <section id="two-factor-auth">
        <h3>{operationTitle()}</h3>
        {challenge.status === 'pending' ? null : (
          <p role="alert">{t('two factor challenge unavailable')}</p>
        )}

        {!isProofOnly && challenge.otpauth_url ? (
          <div className="two-factor-qr">
            <p>{t('open app and scan qrcode')}</p>
            <QRCodeSVG value={challenge.otpauth_url} size={256} />
            {challenge.secret ? (
              <p>
                {t('2fa secret')}
                <code className="two-factor-secret">{challenge.secret}</code>
              </p>
            ) : null}
          </div>
        ) : null}

        {isProofOnly ? <p>{t('disable 2fa proof hint')}</p> : null}

        <form method="post" onSubmit={submitCode}>
          <ul className="typecho-option">
            <li>
              <label className="typecho-label" htmlFor="two-factor-code">
                {t('input 2fa code')}
              </label>
              <input
                id="two-factor-code"
                name="code"
                type="text"
                className="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(event) => setCode(event.target.value.replaceAll(/\D/gu, '').slice(0, 6))}
                disabled={busy || challenge.status !== 'pending'}
              />
              <p className="description" role={error ? 'alert' : undefined}>
                {error || t('2fa code retry hint')}
              </p>
            </li>
          </ul>
          <ul className="typecho-option typecho-option-submit">
            <li>
              <button
                type="submit"
                className="btn primary"
                disabled={busy || challenge.status !== 'pending' || code.length !== 6}
              >
                {busy ? t('loading') : t('confirm 2fa change')}
              </button>
              <button
                type="button"
                className="btn"
                onClick={cancelChallenge}
                disabled={busy || challenge.status !== 'pending'}
              >
                {t('cancel')}
              </button>
            </li>
          </ul>
        </form>
      </section>
    );
  }

  return (
    <section id="two-factor-auth">
      <h3>{t('two factor auth')}</h3>
      {enabled ? (
        <div>
          <output>{t('2fa enabled status')}</output>
          <button
            className="btn primary"
            type="button"
            onClick={() => startOperation('replace')}
            disabled={busy}
          >
            {t('replace 2fa')}
          </button>{' '}
          <button
            className="btn"
            type="button"
            onClick={() => startOperation('disable')}
            disabled={busy}
          >
            {t('disable 2fa')}
          </button>
        </div>
      ) : (
        <div>
          <p>{t('2fa description 1')}</p>
          <p>{t('2fa description 2')}</p>
          <button
            className="btn primary"
            type="button"
            onClick={() => startOperation('enable')}
            disabled={busy}
          >
            {t('enable 2fa')}
          </button>
        </div>
      )}
    </section>
  );
}
