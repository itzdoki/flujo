import { sh } from './sh.ts';

// Thrown after the failure was already notified, so the top-level handler does not notify it again.
export class NotifiedError extends Error {}

export type Urgency = 'low' | 'normal' | 'critical';

// Desktop always; Slack only if a webhook is configured. A notification that fails is left in the journal and never stops the run.
export async function notify(title: string, body: string, urgency: Urgency = 'normal'): Promise<void> {
  const desk = await sh('notify-send', ['--app-name=flujo', `--urgency=${urgency}`, title, body]).catch(
    (err: unknown) => ({ code: 1, stdout: '', stderr: String(err) }),
  );
  if (desk.code !== 0) console.error(`desktop notification not sent: ${desk.stderr.trim()}`);
  const hook = process.env.SLACK_WEBHOOK_URL;
  if (!hook) return;
  const icon = urgency === 'critical' ? ':red_circle: ' : '';
  try {
    const res = await fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `${icon}*${title}*\n${body}` }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error(`Slack notification not sent: ${res.status} ${await res.text()}`);
  } catch (err) {
    console.error(`Slack notification not sent: ${err instanceof Error ? err.message : err}`);
  }
}
