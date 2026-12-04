const loginForm = document.getElementById('loginForm');
const mfaForm = document.getElementById('mfaForm');
const authStatus = document.getElementById('authStatus');
let csrf;

async function authRequest(path, body) {
  const response = await fetch(`/api/auth/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Sign-in request failed.');
  if (data.csrf) csrf = data.csrf;
  return data;
}

function showAuthError(error) {
  authStatus.classList.add('text-danger');
  authStatus.textContent = error.message;
}

const ready = authRequest('session').then((session) => {
  if (session.authenticated) window.location.replace('/');
  if (!session.recoverySupported) {
    document.querySelector('label[for="code"]').textContent = 'Google Authenticator code';
    document.getElementById('code').maxLength = 6;
    document.getElementById('code').inputMode = 'numeric';
    document.getElementById('manualRecovery').hidden = false;
  }
});
ready.catch(showAuthError);

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = loginForm.querySelector('button');
  button.disabled = true;
  authStatus.textContent = '';
  try {
    await ready;
    const data = await authRequest('login', {
      email: document.getElementById('email').value,
      password: document.getElementById('password').value
    });
    document.getElementById('password').value = '';
    loginForm.hidden = true;
    if (data.enrollmentRequired) {
      const enrollment = await authRequest('enrollment');
      document.getElementById('qrCode').src = enrollment.qrCode;
      document.getElementById('setupKey').textContent = enrollment.secret;
      document.getElementById('enrollment').hidden = false;
    }
    mfaForm.hidden = false;
    document.getElementById('code').focus();
  } catch (error) {
    showAuthError(error);
    if (loginForm.hidden) {
      authStatus.append(' Reload this page to restart sign-in.');
    }
  } finally {
    button.disabled = false;
  }
});

mfaForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = mfaForm.querySelector('button');
  button.disabled = true;
  authStatus.textContent = '';
  try {
    const data = await authRequest('verify', { code: document.getElementById('code').value.trim() });
    document.getElementById('code').value = '';
    document.getElementById('enrollment').hidden = true;
    document.getElementById('setupKey').textContent = '';
    document.getElementById('qrCode').removeAttribute('src');
    mfaForm.hidden = true;
    if (data.recoveryCodes) {
      document.getElementById('recoveryCodes').textContent = data.recoveryCodes.join('\n');
      document.getElementById('recovery').hidden = false;
    } else {
      window.location.replace('/');
    }
  } catch (error) {
    showAuthError(error);
  } finally {
    button.disabled = false;
  }
});
