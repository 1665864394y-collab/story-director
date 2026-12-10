// 打印「朱批」实际注入给模型的文本（核对措辞口径用；不依赖酒馆）。
import { critiqueText } from '../model.js';

const sample = process.argv[2] || '注意防全知：小兰不知道小白的修为';
console.log(critiqueText(sample, 'chapter'));
