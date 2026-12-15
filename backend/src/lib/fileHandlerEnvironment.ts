/**
 * Environment for a process that opens uploaded files.
 *
 * LibreOffice and the document parser are built from a short allowlist.
 * This class then drops any credential-shaped name, so a later allowlist
 * edit cannot hand the backend's secrets to that process. Values are never
 * logged from here.
 */
export class FileHandlerEnvironment {
  /**
   * Service-role key, API-key encryption secret, provider API keys, and
   * other credentials. Matched on the variable name only.
   */
  static isCredential(name: string): boolean {
    return /SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|SERVICE_ROLE/i.test(name);
  }

  /** Copy `env` with credential-shaped names removed. */
  static withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const copy: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined || FileHandlerEnvironment.isCredential(name)) continue;
      copy[name] = value;
    }
    return copy;
  }
}
