// 解析器自检：喂一份「按新格式」的模型输出，确认段数/标题/分析都对。
import { subdivFromBlock, SD } from '../model.js';

const block = `分析: 这一拍要让人看到账本的事浮出水面。分两段：先试探，再摊牌。
标题: 试探与旧账
段: 共 1~2 段，从 1 连续编号
1. 她把茶推过来，先问一句闲话 → 他顺着应了，气氛松下来
2. 他提起那笔旧账 → 她端着茶没放下，屋里静了一瞬`;

const out = subdivFromBlock(block, { beat: 2, limit: 2 });
console.log(JSON.stringify(out, null, 2));
console.log('段数 =', out[SD.items].length, '（应为 2）');
