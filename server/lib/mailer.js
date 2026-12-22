// In production this calls the email provider. Locally it writes to the outbox table,
// with a short delay to behave like a network call.
export function createMailer(db, { delayMs = 25 } = {}) {
  function record({ to, subject, body }) {
    db.prepare('INSERT INTO outbox (to_addr, subject, body) VALUES (?, ?, ?)').run(to, subject, body);
  }

  return {
    record,
    async pause() {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    },
    async send(message) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      record(message);
    },
  };
}
