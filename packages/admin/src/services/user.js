import request from '../utils/request.js';

export const getTwoFactorStatus = (email) => {
  const query = email ? `?email=${encodeURIComponent(email)}` : '';

  return request({ url: `token/2fa${query}`, method: 'GET' });
};

export const get2FAToken = getTwoFactorStatus;

export const startTwoFactorChallenge = (operation) =>
  request({ url: 'token/2fa', method: 'POST', body: { action: 'start', operation } });

export const confirmTwoFactorChallenge = (data) =>
  request({ url: 'token/2fa', method: 'POST', body: { action: 'confirm', ...data } });

export const cancelTwoFactorChallenge = (challengeId) =>
  request({
    url: 'token/2fa',
    method: 'POST',
    body: { action: 'cancel', challengeId },
  });

export const getTwoFactorChallenge = (challengeId) => {
  const query = challengeId
    ? `?action=challenge&challengeId=${encodeURIComponent(challengeId)}`
    : '?action=challenge';

  return request({ url: `token/2fa${query}`, method: 'GET' });
};

export const recoverTwoFactorChallenge = (challengeId) =>
  request({
    url: 'token/2fa',
    method: 'POST',
    body: { action: 'recover', challengeId },
  });

export const gen2FAToken = (data) => request({ url: 'token/2fa', method: 'POST', body: data });

export const updateProfile = (data) => request({ url: 'user', method: 'PUT', body: data });

export const getUserList = ({ page }) =>
  request({
    url: `user?page=${page}`,
    method: 'GET',
  });

export const updateUser = ({ id, ...data }) =>
  request({ url: `user/${id}`, method: 'PUT', body: data });

export const deleteUser = ({ id }) => request({ url: `user/${id}`, method: 'DELETE' });
