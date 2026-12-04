window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});

document.getElementById('logoutButton').addEventListener('click', async () => {
  const status = document.getElementById('adminStatus');
  const button = document.getElementById('logoutButton');
  button.disabled = true;
  try {
    const response = await fetch('/api/auth/session');
    const session = await response.json();
    if (!response.ok) throw new Error(session.error || 'Could not check the session.');
    const logout = await fetch('/api/auth/logout', {
      method: 'POST', headers: { 'X-CSRF-Token': session.csrf }
    });
    if (!logout.ok) {
      const result = await logout.json();
      throw new Error(result.error || 'Could not sign out.');
    }
    window.location.replace('/login');
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
});
