import { config } from './config.ts';
import { validateConfig } from './validate-config.ts';

const args = process.argv.slice(2);
if (args.length !== 1 || (args[0] !== '--check' && args[0] !== '--print-config')) {
  console.error('Usage: node load/reactions-629/inspect-config.ts --check | --print-config');
  process.exitCode = 2;
} else {
  const errors = validateConfig();
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else if (args[0] === '--print-config') {
    console.log(JSON.stringify(config, null, 2));
  } else {
    console.log('#629 PR 7 config valid');
  }
}
