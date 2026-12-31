/**
 * Settings → Notifications (owner 2026-12-27): when belayterm, in the background, shows a
 * system notification about a session. Kept in main, which shows them.
 */
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import type { AttentionSettings, AttentionSwitch } from '../../shared/ipc';
import { getAttentionSettings, setAttentionSetting } from '../api/bridge';

export function NotificationSettings(): JSX.Element | null {
  const [settings, setSettings] = useState<AttentionSettings | null>(null);
  useEffect(() => {
    let live = true;
    void getAttentionSettings().then((answer) => {
      if (live) setSettings(answer);
    });
    return () => {
      live = false;
    };
  }, []);
  if (settings === null) {
    return null;
  }
  const toggle = (which: AttentionSwitch, on: boolean): void => {
    void setAttentionSetting(which, on).then((answer) => setSettings(answer ?? settings));
  };
  return (
    <section className="bt-settings__section bt-notify" aria-labelledby="bt-settings-notify">
      <h3 id="bt-settings-notify" className="bt-settings__heading">
        Notifications
      </h3>
      <label className="bt-settings__check">
        <input type="checkbox" className="bt-notify__needs" checked={settings.needs} onChange={(event) => toggle('needs', event.currentTarget.checked)} />{' '}
        Tell me when a session may be waiting for me, an agent stops, or something failed
      </label>
      <label className="bt-settings__check">
        <input type="checkbox" className="bt-notify__done" checked={settings.done} onChange={(event) => toggle('done', event.currentTarget.checked)} />{' '}
        Also tell me when something finishes
      </label>
      <p className="bt-settings__note">
        Only while belayterm is open and not in front, for hosts that are connected. In front, the
        Needs attention list in the sidebar shows the same. Nothing is sent anywhere.
      </p>
    </section>
  );
}
