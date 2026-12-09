import { writeFile } from 'node:fs/promises';

export async function writeDiagnostic(path: string, contents: () => string) {
  try {
    await writeFile(path, contents(), {mode: 0o600});
  } catch (error) {
    console.warn(`Could not save diagnostic ${path}:`, error);
  }
}

export function writeDiagnosticJson(path: string, data: unknown) {
  return writeDiagnostic(path, () => JSON.stringify(data) + '\n');
}
