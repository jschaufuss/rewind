import { defineComponent, signal, SignalElement } from '@srljs/core';

/** Personal delivery settings. The server identifies the user from the session. */
export class MailSettings extends SignalElement {
  email = signal('');
  date = signal('12-01');
  time = signal('12:00');
  timezone = signal(Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin');
  enabled = signal(true);
  configured = signal(false);
  loading = signal(true);
  message = signal('');
  savedEmail = signal('');

  connectedCallback() {
    super.connectedCallback();
    void this.load();
  }

  async load() {
    try {
      const response = await fetch('/api/wrapped-mail', { cache: 'no-store' });
      if (!response.ok) throw new Error('Die Einstellungen konnten nicht geladen werden.');
      const data = await response.json();
      this.configured.value = data.configured;
      if (data.settings) {
        const s = data.settings;
        this.email.value = s.email;
        this.savedEmail.value = s.email;
        this.date.value = `${String(s.month).padStart(2, '0')}-${String(s.day).padStart(2, '0')}`;
        this.time.value = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
        this.timezone.value = s.timezone;
        this.enabled.value = s.enabled;
      }
    } catch (error) {
      this.message.value = error instanceof Error ? error.message : 'Fehler beim Laden.';
    } finally { this.loading.value = false; }
  }

  /** @param {Event} event */
  async save(event) {
    event.preventDefault();
    const [month, day] = this.date.value.split('-').map(Number);
    const [hour, minute] = this.time.value.split(':').map(Number);
    this.loading.value = true;
    this.message.value = '';
    try {
      const response = await fetch('/api/wrapped-mail', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: this.email.value, month, day, hour, minute, timezone: this.timezone.value, enabled: this.enabled.value }),
      });
      if (!response.ok) throw new Error('Speichern fehlgeschlagen. Prüfe Adresse, Datum und Zeitzone.');
      const saved = await response.json();
      this.savedEmail.value = saved.email;
      this.message.value = 'Deine Einstellungen wurden gespeichert.';
    } catch (error) {
      this.message.value = error instanceof Error ? error.message : 'Fehler beim Speichern.';
    } finally { this.loading.value = false; }
  }

  async sendTest() {
    this.loading.value = true;
    this.message.value = '';
    try {
      const response = await fetch('/api/wrapped-mail/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (response.status === 429) throw new Error('Bitte warte eine Minute vor der nächsten Testmail.');
      if (!response.ok) throw new Error('Die Testmail konnte nicht versendet werden.');
      this.message.value = `Testmail an ${this.savedEmail.value} wurde vom Mailserver angenommen.`;
    } catch (error) {
      this.message.value = error instanceof Error ? error.message : 'Fehler beim Versand.';
    } finally { this.loading.value = false; }
  }

  /** @param {string} value */ setEmail(value) { this.email.value = value; }
  /** @param {string} value */ setDate(value) { this.date.value = value; }
  /** @param {string} value */ setTime(value) { this.time.value = value; }
  /** @param {string} value */ setTimezone(value) { this.timezone.value = value; }
  /** @param {boolean} value */ setEnabled(value) { this.enabled.value = value; }
}

await defineComponent({ tag: 'app-mail-settings', element: MailSettings, module: import.meta.url });
