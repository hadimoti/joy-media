import { useState } from 'react';

export function CopyChatGptLink() {
  const [message, setMessage] = useState('');
  async function copy() {
    let copied = false;
    try {
      copied = (await window.joyDesktop?.copyChatGptSignInLink?.()) === true;
    } catch {
      // Only a fixed status belongs in the settings UI.
    }
    setMessage(
      copied
        ? 'Link copied. Paste it in your preferred browser profile. Keep it private.'
        : 'Could not copy the link. Try again while sign-in is pending.',
    );
  }
  return (
    <>
      <button
        type="button"
        className="button-secondary"
        data-joy-chatgpt-copy="true"
        onClick={() => void copy()}
      >
        Copy sign-in link
      </button>
      {message && <span role="status">{message}</span>}
    </>
  );
}
