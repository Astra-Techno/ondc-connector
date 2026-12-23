// Loading this file registers every handler in the folder
require('fs').readdirSync(__dirname)
  .filter(file => file.endsWith('.js') && file !== 'index.js')
  .forEach(file => require(`./${file}`));
