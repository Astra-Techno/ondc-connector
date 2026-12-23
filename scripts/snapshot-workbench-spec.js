// Read reference data only. Never execute downloaded mock generator code.
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const reference = path.resolve(process.argv[2] || '.workbench-spec-reference');
const pinnedCommit = '09372adea840b3026fc4b4e53330f1dcf4c7aa11';
const checkedOutCommit = execFileSync('git', ['-C', reference, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (checkedOutCommit !== pinnedCommit) throw new Error(`Expected official reference ${pinnedCommit}, found ${checkedOutCommit}`);
const directory = path.join(reference, 'config/flows/GROCERY');
const flows = {};
for (const file of fs.readdirSync(directory).filter(f => f.endsWith('.yaml'))) {
  const source = fs.readFileSync(path.join(directory, file), 'utf8');
  flows[file.replace(/\.yaml$/, '')] = source.split(/^  - api: /m).slice(1).map(block => ({
    api: block.split(/\r?\n/)[0],
    action: block.match(/^    action_id: (.+)/m)[1].trim(),
    unsolicited: /^    unsolicited: true\r?$/m.test(block),
    validatorSha256: createHash('sha256').update(Buffer.from(block.match(/^      validate: (\S+)/m)?.[1] || '', 'base64')).digest('hex'),
  }));
}
fs.mkdirSync('tests/fixtures', { recursive: true });
fs.writeFileSync('tests/fixtures/workbench-flows.json', JSON.stringify({
  source: 'https://github.com/ONDC-Official/automation-specifications',
  branch: 'release-eks-RET10-1.2.0',
  commit: pinnedCommit, flows,
}, null, 2) + '\n');
