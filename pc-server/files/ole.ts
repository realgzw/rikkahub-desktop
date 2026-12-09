// files/ole.ts — OLE2 复合文档(CFBF)读取器
//
// .doc/.xls/.ppt/.wps/.et 这五种老 Office 格式在外壳上是同一个东西:OLE2 复合文档,
// 内部按"流(stream)"组织,类似一个微型文件系统。Word 的正文在 WordDocument 流里,
// Excel 的工作表在 Workbook 流里,PowerPoint 的讲义在 PowerPoint Document 流里。
// 所以五个格式只需要一个容器读取器 + 三个记录级解析器,不必各写一套。
//
// 为什么手写而不引 cfb/node-xlsjs:
//   1. 与 zip-file.ts 同构——项目已确立"格式容器自己读、随机访问、只取需要的部分"
//      的惯例,引第三方库会让两套 IO 模型并存。
//   2. 我们只要"按名取流字节",不需要写支持、不需要 ObjectPool 抽象、不需要
//      处理加密文档。cfb 库 60% 的代码对我们无用,却要跟着 bun --compile 走。
//
// 内存纪律(对齐 zip-file.ts):打开时只读 512 字节头 + FAT + 目录(几百 KB 级),
// 流字节按需读出。老 .xls 常见几十 MB,但工作表数据以记录形式流式扫描,不会把
// 整个流展开成对象树。
//
// 安全自保:复合文档的扇区链是文件里的整数,损坏或恶意文件能构造出环、超大链、
// 越界扇区。本文件对三件事都设了硬上限(visited 去环、maxSectors 限长、readSector
// 越界返回空),上限被触发时按"读到哪算哪"降级,绝不抛异常给上层。

import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** CFBF 魔数:所有 OLE2 复合文档的前 8 字节。 */
export const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const FREE_SECTOR = 0xffffffff;
const END_OF_CHAIN = 0xfffffffe;
/** >= 此值的扇区号都是"特殊标记"而非真实扇区(FREESECT/ENDOFCHAIN/FATSECT/DIFSECT)。 */
const SPECIAL_SECTOR_FLOOR = 0xfffffffa;

const DIR_ENTRY_SIZE = 128;
/** 目录项上限。正常文档几十个,上万已属异常,防损坏文件把目录链拉成天量。 */
const MAX_DIR_ENTRIES = 200_000;
/** 单流字节上限。超过这个体量的 Office 文档在解析阶段就该被判为异常。 */
const MAX_STREAM_BYTES = 1024 * 1024 * 1024;

export const OLE_TYPE_STORAGE = 1;
export const OLE_TYPE_STREAM = 2;
export const OLE_TYPE_ROOT = 5;

export interface OleEntry {
  index: number;
  name: string;
  /** 1=storage(子目录) 2=stream(流) 5=root */
  type: number;
  size: number;
  startSector: number;
  leftSibling: number;
  rightSibling: number;
  child: number;
}

export class OleFile {
  private fd: number;
  private fileSize: number;
  private sectorSize = 512;
  private miniSectorSize = 64;
  private miniCutoff = 4096;
  private dirStartSector = END_OF_CHAIN;
  private fat: number[] = [];
  private miniFat: number[] = [];
  private dirEntries: OleEntry[] = [];
  /** root 条目持有的 mini stream 本体(小流从这个缓冲里切)。 */
  private miniStream: Buffer = Buffer.alloc(0);
  private closed = false;

  constructor(path: string) {
    this.fd = openSync(path, "r");
    try {
      this.fileSize = fstatSync(this.fd).size;
      this.parseHeader();
      this.fat = this.buildFat();
      this.readDirectory();
      this.readMiniStream();
    } catch (err) {
      closeSync(this.fd);
      this.closed = true;
      throw err;
    }
  }

  // ── 底层读取 ────────────────────────────────────────────────────────────

  private readAt(position: number, length: number): Buffer {
    if (length <= 0 || position < 0 || position >= this.fileSize) return Buffer.alloc(0);
    const capped = Math.min(length, this.fileSize - position);
    const buf = Buffer.alloc(capped);
    let total = 0;
    while (total < capped) {
      const n = readSync(this.fd, buf, total, capped - total, position + total);
      if (n <= 0) break;
      total += n;
    }
    return total === capped ? buf : buf.subarray(0, total);
  }

  /** 扇区 N 的文件偏移:头占第 0 个扇区位置,所以 (N+1) 个扇区宽。 */
  private readSector(sector: number): Buffer {
    if (!Number.isFinite(sector) || sector < 0 || sector >= SPECIAL_SECTOR_FLOOR) return Buffer.alloc(0);
    return this.readAt((sector + 1) * this.sectorSize, this.sectorSize);
  }

  private readMiniSector(sector: number): Buffer {
    const start = sector * this.miniSectorSize;
    if (start < 0 || start >= this.miniStream.length) return Buffer.alloc(0);
    return this.miniStream.subarray(start, Math.min(start + this.miniSectorSize, this.miniStream.length));
  }

  // ── 头 / FAT / 目录 ─────────────────────────────────────────────────────

  private parseHeader(): void {
    const header = this.readAt(0, 512);
    if (header.length < 512 || !header.subarray(0, 8).equals(OLE_SIGNATURE)) {
      throw new Error("not an OLE2 compound document (signature mismatch)");
    }
    const sectorShift = header.readUInt16LE(0x1e);
    const miniSectorShift = header.readUInt16LE(0x20);
    // 规范只允许 9(512B) 与 12(4096B);其它值一律按损坏处理,不做猜测性兼容。
    if (sectorShift !== 9 && sectorShift !== 12) {
      throw new Error(`unsupported OLE sector shift: ${sectorShift}`);
    }
    if (miniSectorShift !== 6) {
      throw new Error(`unsupported OLE mini sector shift: ${miniSectorShift}`);
    }
    this.sectorSize = 1 << sectorShift;
    this.miniSectorSize = 1 << miniSectorShift;
    this.miniCutoff = header.readUInt32LE(0x38);
    if (!this.miniCutoff || this.miniCutoff > this.sectorSize * 16) this.miniCutoff = 4096;
    this.dirStartSector = header.readUInt32LE(0x30);
  }

  /** 汇总 DIFAT(头部 109 项 + 扩展扇区链)后展开全部 FAT 扇区。 */
  private buildFat(): number[] {
    const header = this.readAt(0, 512);
    const fatSectorIds: number[] = [];
    // 头部 0x4C 起是 109 个 FAT 扇区号,未用的填 FREESECT。
    for (let i = 0; i < 109; i += 1) {
      const id = header.readUInt32LE(0x4c + i * 4);
      if (id !== FREE_SECTOR && id < SPECIAL_SECTOR_FLOOR) fatSectorIds.push(id);
    }
    // 扩展 DIFAT:每个扇区最后 4 字节指向下一个 DIFAT 扇区。
    let difatSector = header.readUInt32LE(0x44);
    let difatCount = header.readUInt32LE(0x48);
    const perSector = this.sectorSize / 4 - 1;
    const guard = new Set<number>();
    while (difatSector < SPECIAL_SECTOR_FLOOR && difatCount > 0) {
      if (guard.has(difatSector)) break;
      guard.add(difatSector);
      const buf = this.readSector(difatSector);
      if (buf.length < this.sectorSize) break;
      for (let i = 0; i < perSector; i += 1) {
        const id = buf.readUInt32LE(i * 4);
        if (id !== FREE_SECTOR && id < SPECIAL_SECTOR_FLOOR) fatSectorIds.push(id);
      }
      difatSector = buf.readUInt32LE(perSector * 4);
      difatCount -= 1;
    }
    // 展开:每个 FAT 扇区装 sectorSize/4 个表项。
    const fat: number[] = [];
    for (const id of fatSectorIds) {
      const buf = this.readSector(id);
      if (buf.length < this.sectorSize) continue;
      for (let i = 0; i < this.sectorSize / 4; i += 1) {
        fat.push(buf.readUInt32LE(i * 4));
      }
    }
    return fat;
  }

  private buildMiniFat(): number[] {
    const header = this.readAt(0, 512);
    const start = header.readUInt32LE(0x3c);
    const count = header.readUInt32LE(0x40);
    if (start >= SPECIAL_SECTOR_FLOOR || count === 0) return [];
    const buf = this.readChain(start, this.fat, Math.min(count * this.sectorSize, MAX_STREAM_BYTES), false);
    const table: number[] = [];
    for (let i = 0; i + 4 <= buf.length; i += 4) table.push(buf.readUInt32LE(i));
    return table;
  }

  private readDirectory(): void {
    if (this.dirStartSector >= SPECIAL_SECTOR_FLOOR) return;
    const countHint = Math.min(MAX_DIR_ENTRIES * DIR_ENTRY_SIZE, this.fileSize);
    const raw = this.readChain(this.dirStartSector, this.fat, countHint, false);
    for (let off = 0; off + DIR_ENTRY_SIZE <= raw.length; off += DIR_ENTRY_SIZE) {
      if (this.dirEntries.length >= MAX_DIR_ENTRIES) break;
      const entry = this.parseDirEntry(raw, off, this.dirEntries.length);
      if (entry) this.dirEntries.push(entry);
    }
  }

  private parseDirEntry(buf: Buffer, off: number, index: number): OleEntry | null {
    const type = buf.readUInt8(off + 0x42);
    if (type !== OLE_TYPE_STORAGE && type !== OLE_TYPE_STREAM && type !== OLE_TYPE_ROOT) return null;
    const nameBytes = buf.readUInt16LE(off + 0x40);
    // 名字含结尾 NUL,长度以字节计,上限 64。
    const nameLen = Math.max(0, Math.min(64, nameBytes) - 2);
    const name = nameLen > 0 ? buf.subarray(off, off + nameLen).toString("utf16le") : "";
    const sizeLo = buf.readUInt32LE(off + 0x78);
    const sizeHi = buf.readUInt32LE(off + 0x7c);
    return {
      index,
      name,
      type,
      size: sizeHi > 0 ? MAX_STREAM_BYTES : Math.min(sizeLo, MAX_STREAM_BYTES),
      startSector: buf.readUInt32LE(off + 0x74),
      leftSibling: buf.readUInt32LE(off + 0x44),
      rightSibling: buf.readUInt32LE(off + 0x48),
      child: buf.readUInt32LE(off + 0x4c),
    };
  }

  private readMiniStream(): void {
    this.miniFat = this.buildMiniFat();
    const root = this.dirEntries.find((e) => e.type === OLE_TYPE_ROOT);
    if (!root || root.startSector >= SPECIAL_SECTOR_FLOOR || root.size === 0) return;
    this.miniStream = this.readChain(root.startSector, this.fat, Math.min(root.size, MAX_STREAM_BYTES), false);
  }

  /** 沿扇区链拼接字节;expectedSize 为 0 表示"读到链尾"。 */
  private readChain(startSector: number, table: number[], expectedSize: number, mini: boolean): Buffer {
    if (startSector >= SPECIAL_SECTOR_FLOOR) return Buffer.alloc(0);
    const want = expectedSize > 0 ? expectedSize : Number.POSITIVE_INFINITY;
    const chunks: Buffer[] = [];
    const visited = new Set<number>();
    let next = startSector;
    let produced = 0;
    while (next < SPECIAL_SECTOR_FLOOR && produced < want) {
      // 环检测:损坏文件里 A→B→A 的链会死循环,visited 一挡即停。
      if (visited.has(next)) break;
      visited.add(next);
      if (visited.size > MAX_DIR_ENTRIES * 4) break;
      const chunk = mini ? this.readMiniSector(next) : this.readSector(next);
      if (chunk.length === 0) break;
      chunks.push(chunk);
      produced += chunk.length;
      const nxt = table[next];
      if (nxt === undefined || nxt === END_OF_CHAIN) break;
      next = nxt;
    }
    const all = Buffer.concat(chunks);
    return Number.isFinite(want) && all.length > want ? all.subarray(0, want) : all;
  }

  // ── 对外接口 ────────────────────────────────────────────────────────────

  entries(): readonly OleEntry[] {
    return this.dirEntries;
  }

  /** 按流名取字节。名字大小写不敏感(不同生成器写法不一:Workbook / workbook)。 */
  readStream(name: string): Buffer | null {
    const target = name.toLowerCase();
    const entry = this.dirEntries.find((e) => e.type === OLE_TYPE_STREAM && e.name.toLowerCase() === target);
    return entry ? this.readEntry(entry) : null;
  }

  /** 按优先级尝试多个流名——WPS 与 Office 对同一内容用的流名不总一致。 */
  readFirstStream(names: readonly string[]): { name: string; data: Buffer } | null {
    for (const name of names) {
      const data = this.readStream(name);
      if (data && data.length > 0) return { name, data };
    }
    return null;
  }

  readEntry(entry: OleEntry): Buffer | null {
    if (entry.type !== OLE_TYPE_STREAM) return null;
    if (entry.size === 0) return Buffer.alloc(0);
    // 小于 cutoff 的流存在 mini stream 里,否则走常规 FAT 链。
    if (entry.size < this.miniCutoff) {
      return this.readChain(entry.startSector, this.miniFat, entry.size, true);
    }
    return this.readChain(entry.startSector, this.fat, entry.size, false);
  }

  /** 流名清单(调试与降级诊断用)。 */
  streamNames(): string[] {
    return this.dirEntries.filter((e) => e.type === OLE_TYPE_STREAM).map((e) => e.name);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { closeSync(this.fd); } catch { /* 已关闭 */ }
  }
}

/** 便捷包装:打开→回调→保证关闭。 */
export function withOleFile<T>(path: string, fn: (ole: OleFile) => T): T {
  const ole = new OleFile(path);
  try {
    return fn(ole);
  } finally {
    ole.close();
  }
}

/** 判断文件头是否为 OLE2 复合文档(上传侧类型检测也用同一判据)。 */
export function isOleHeader(head: Buffer): boolean {
  return head.length >= 8 && head.subarray(0, 8).equals(OLE_SIGNATURE);
}
