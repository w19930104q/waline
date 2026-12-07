import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';

import Header from '../../components/Header.jsx';
import { resetPassword } from '../../services/auth.js';

const SEP = ' • ';

export default function ResetPassword() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [error, setError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const token = useMemo(() => new URLSearchParams(location.search).get('token') ?? '', []);

  const onSubmit = async (event) => {
    event.preventDefault();
    setError(false);

    const password = event.target.password.value;
    const confirm = event.target.confirm.value;

    if (!password || !confirm) {
      setError(t('please input password'));
      return;
    }

    if (password !== confirm) {
      setError(t("passwords don't match"));
      return;
    }

    try {
      setSubmitting(true);
      await resetPassword({ token, password });
      alert(t('reset password success! please login with your new password'));
      navigate('/ui/login');
    } catch {
      setError(t('reset password link is invalid or expired'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Header />
      <div
        className="message popup notice"
        style={{
          position: 'fixed',
          top: 0,
          display: error ? 'block' : 'none',
        }}
      >
        <ul>{error ? <li>{error}</li> : null}</ul>
      </div>
      <div className="typecho-login-wrap">
        <div className="typecho-login">
          <form method="post" onSubmit={onSubmit}>
            <ul className="typecho-option">
              <li>
                <label htmlFor="password" className="sr-only">
                  {t('password')}
                </label>
                <input
                  type="password"
                  id="password"
                  name="password"
                  placeholder={t('password')}
                  className="text-l w-100"
                  autoComplete="new-password"
                />
              </li>
              <li>
                <label htmlFor="confirm" className="sr-only">
                  {t('password again')}
                </label>
                <input
                  type="password"
                  id="confirm"
                  name="confirm"
                  placeholder={t('password again')}
                  className="text-l w-100"
                  autoComplete="new-password"
                />
              </li>
            </ul>
            <p className="submit">
              <button
                type="submit"
                disabled={submitting || !token}
                className="btn btn-l w-100 primary"
              >
                {t('update password')}
              </button>
            </p>
          </form>

          <p className="more-link">
            <Link to="/ui">{t('back to home')}</Link>
            {SEP}
            <Link to="/ui/login">{t('register.login')}</Link>
          </p>
        </div>
      </div>
    </>
  );
}
