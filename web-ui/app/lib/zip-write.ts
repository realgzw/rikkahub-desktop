// lib/zip-write.ts — 最小 ZIP 写入器(store 模式,不压缩)
//
// 用途:docx / xlsx 都是"一堆 XML 打成一个 zip",浏览器端要落盘就得自己打包。
// 纪律(与 pc-server/files/zip-file.ts、xlsx.ts、ole.ts 同构):零外部依赖,手写字节。
//
// 为什么 store 而不 deflate:
//   - 不引 pako/fflate;而 zlib 只在 node 侧有,前端跑不了。
//   - docx/xlsx 内部 XML 也就几十 KB 到几 MB,不压缩对 Word/Excel 打开速度无感,
//     对存盘体积无感(内网共享盘不是瓶颈)。压缩率换来的复杂度不值得。
//   - 不压缩 = 条目数据就是原文,出问题时能直接 `unzip` 出来对照,排查成本最低。
//
// 不支持 zip64:我们写的是单文件导出,4GB 以内足够;超出直接报错而不是写出坏包。

export interface ZipWriteEntry {
  /** 条目名,必须用正斜杠(APPNOTE 4.4.17)。docx/xlsx 的固定路径都是 ASCII。 */
  name: string;
  data: Uint8Array | string;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 追加写入变长字节缓冲。比"先算总长再填"少一轮遍历,也比拼字符串稳(NUL 安全)。 */
class ByteWriter {
  private buf = new Uint8Array(4096);
  private len = 0;

  get length(): number {
    return this.len;
  }

  private ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u16(value: number): void {
    this.ensure(2);
    this.buf[this.len] = value & 0xff;
    this.buf[this.len + 1] = (value >>> 8) & 0xff;
    this.len += 2;
  }

  u32(value: number): void {
    this.ensure(4);
    this.buf[this.len] = value & 0xff;
    this.buf[this.len + 1] = (value >>> 8) & 0xff;
    this.buf[this.len + 2] = (value >>> 16) & 0xff;
    this.buf[this.len + 3] = (value >>> 24) & 0xff;
    this.len += 4;
  }

  bytes(data: Uint8Array): void {
    this.ensure(data.length);
    this.buf.set(data, this.len);
    this.len += data.length;
  }

  toBytes(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/** DOS 时间戳(2 秒精度)。用当前本地时间,资源管理器里显示的修改时间才合理。 */
function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function toBytes(data: Uint8Array | string): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : data;
}

/**
 * 把条目打成 zip(store 模式)并返回完整字节。
 * 顺序即写入顺序,不做目录条目(docx/xlsx 读端都按显式路径找文件,不需要目录项)。
 */
export function buildZip(entries: readonly ZipWriteEntry[]): Uint8Array {
  if (entries.length === 0) throw new Error("zip: 没有条目");
  if (entries.length > 0xfffe) throw new Error("zip: 条目过多");

  const stamp = dosDateTime(new Date());
  const out = new ByteWriter();
  const central: { name: Uint8Array; crc: number; size: number; offset: number }[] = [];

  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.name.replace(/\\/g, "/"));
    const data = toBytes(entry.data);
    if (data.length > 0xfffffffe) throw new Error("zip: 条目超过 4GB(不支持 zip64)");
    // 名字里的非 ASCII(中文文件名不会出现在 docx 内部,但别赌)⇒ 置 EFS 位让读端按 UTF-8 解。
    const flags = 0x0800;
    const offset = out.length;

    // local file header: 30 字节定长 + name
    out.u32(0x04034b50);
    out.u16(20); // version needed
    out.u16(flags);
    out.u16(0); // 0 = store
    out.u16(stamp.time);
    out.u16(stamp.date);
    out.u32(crc32(data));
    out.u32(data.length); // compressed size(= uncompressed,store)
    out.u32(data.length);
    out.u16(name.length);
    out.u16(0); // extra
    out.bytes(name);
    out.bytes(data);

    central.push({ name, crc: crc32(data), size: data.length, offset });
  }

  const centralOffset = out.length;
  for (const item of central) {
    // central directory header: 46 字节定长 + name
    out.u32(0x02014b50);
    out.u16(20); // version made by(低字节 20 ⇒ MS-DOS,高字节 0)
    out.u16(20); // version needed
    out.u16(0x0800);
    out.u16(0);
    out.u16(stamp.time);
    out.u16(stamp.date);
    out.u32(item.crc);
    out.u32(item.size);
    out.u32(item.size);
    out.u16(item.name.length);
    out.u16(0); // extra
    out.u16(0); // comment
    out.u16(0); // disk number start
    out.u16(0); // internal attributes
    out.u32(0); // external attributes
    out.u32(item.offset);
    out.bytes(item.name);
  }

  const centralSize = out.length - centralOffset;
  // EOCD: 22 字节
  out.u32(0x06054b50);
  out.u16(0); // disk
  out.u16(0); // disk with central dir
  out.u16(central.length);
  out.u16(central.length);
  out.u32(centralSize);
  out.u32(centralOffset);
  out.u16(0); // comment length

  return out.toBytes();
}

/** 字节 → base64(分块,避免 String.fromCharCode 大数组爆栈)。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 字节 → data URL(交给 exportDataUrlFile 落盘用)。 */
export function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}
