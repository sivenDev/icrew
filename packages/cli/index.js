import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** crew.sh 的绝对路径 */
export const CREW_SH_PATH = fileURLToPath(new URL('./crew.sh', import.meta.url));

/** crew.sh 的内容（Server 起 bot 时写到执行机器的 $HOME/.crew/bin/crew） */
export function crewScript() {
  return readFileSync(CREW_SH_PATH, 'utf8');
}
