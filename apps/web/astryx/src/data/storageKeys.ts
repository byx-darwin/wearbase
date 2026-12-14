import manifest from '../../package.json' with { type: 'json' };

const { name, storageNamespace }: { name: string; storageNamespace?: string } = manifest;
const namespace = storageNamespace?.trim() || name;
const isOriginalTemplate = namespace === 'astryx-admin-template';
// The original template keeps its historical keys, including the shorter
// enterprise prefix. All other projects use a separate, unambiguous key space.
const prefix = isOriginalTemplate ? namespace : 'astryx-project:' + encodeURIComponent(namespace);

export const storageKeys = {
  directory: prefix + ':directory:v1',
  session: prefix + ':session:v1',
  enterprisePrefix: isOriginalTemplate ? 'astryx:enterprise:' : prefix + ':enterprise:',
};
