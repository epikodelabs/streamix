/** @internal Installs generated output despite transient filesystem locks. */
export async function renameVirtualFile(
  rename: (source: string, destination: string) => Promise<void>,
  source: string,
  destination: string,
): Promise<void> {
  const maxRetries = 4;
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (attempt === maxRetries || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      // Windows file watchers and antivirus scanners can hold a short-lived
      // lock on a generated directory. Retry the atomic move itself.
      await new Promise<void>(resolve => setTimeout(resolve, 25 * 2 ** attempt));
    }
  }
}
