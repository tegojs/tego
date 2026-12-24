function normalizePath(value: string) {
  return value.replaceAll(/\\/g, '/');
}

function normalizeForComparison(value: string) {
  const normalized = normalizePath(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function createExternal(cwd: string) {
  const normalizedCwd = normalizeForComparison(cwd).replace(/\/+$/, '');
  const cwdPrefix = normalizedCwd ? `${normalizedCwd}/` : '/';

  return (id: string) => {
    if (id.startsWith('.')) {
      return false;
    }

    const normalizedId = normalizeForComparison(id).split(/[?#]/, 1)[0];
    const isLocalPath = normalizedId === normalizedCwd || normalizedId.startsWith(cwdPrefix);
    return !isLocalPath;
  };
}
