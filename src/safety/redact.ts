/**
 * Redaction — sensitive values never reach logs, artifacts, or LLM-facing
 * evidence in clear text.
 *
 * Artifacts store parameter *templates* ({{ssn}}), never runtime values, so
 * redaction concerns runtime evidence: every string that leaves the process
 * (log lines, observations sent to the model, error messages) is passed
 * through the active Redactor first.
 */
export class Redactor {
  private secrets: string[] = [];

  /** Register a runtime value that must never appear in output. */
  register(value: string | undefined): void {
    if (value && value.length >= 3) this.secrets.push(value);
  }

  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) {
      out = out.split(s).join("[REDACTED]");
    }
    return out;
  }

  redactObject<T>(obj: T): T {
    return JSON.parse(this.redact(JSON.stringify(obj))) as T;
  }
}
