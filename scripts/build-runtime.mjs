// 打包自包含可重定位的 Python + ChromaDB 运行时，并合并各平台资产清单。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLATFORMS = new Set(['win32', 'darwin', 'linux']);
const ARCHES = new Set(['x64', 'arm64']);
const REQUIREMENTS = 'python/requirements.txt';
const BRIDGE = 'python/chroma_bridge.py';

// chromadb 默认嵌入函数的模型名，同时是缓存目录 chroma-cache/<model>/ 的最后一段
const MODEL_NAME = 'all-MiniLM-L6-v2';
const CACHE_DIR = 'chroma-cache';
// ONNXMiniLM_L6_V2._download_model_if_not_exists 认这六个文件，缺任何一个就会重新下载
const MODEL_FILES = ['config.json', 'model.onnx', 'special_tokens_map.json', 'tokenizer_config.json', 'tokenizer.json', 'vocab.txt'];

// 纯冗余目录：删了不影响 import，体积却能省下几十 MB（Lib/test 最大）
const PRUNE_DIRS = new Set(['__pycache__', 'test', 'tests', 'idlelib', 'ensurepip', 'tkinter', 'turtledemo', 'lib2to3']);

// tag 与手动传参都可能带 dsh-mem-v / v 前缀，产物名和清单只认纯版本号
function cleanVersion(version) {
  return version.replace(/^dsh-mem-v/, '').replace(/^v/, '');
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag.startsWith('--')) throw new Error(`unexpected argument: ${flag}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${flag}`);
    out[flag.slice(2)] = value;
  }
  return out;
}

function run(command, args, options = {}) {
  const res = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(-5).join('\n');
    throw new Error(`${command} ${args.join(' ')} failed (exit ${res.status})\n${detail}`);
  }
  return res.stdout ?? '';
}

function copyTree(from, to) {
  // dereference：把 symlink 落成真实文件，避免产物指向构建机上的宿主路径
  fs.cpSync(from, to, { recursive: true, dereference: true });
}

function copyPython(pythonDir, targetDir, platform) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(pythonDir, { withFileTypes: true })) {
    const from = path.join(pythonDir, entry.name);
    const to = path.join(targetDir, entry.name);
    if (!entry.isDirectory()) {
      fs.copyFileSync(from, to);
      continue;
    }
    // Windows standalone 解释器只需要 DLLs/Lib/Scripts，POSIX 整个目录都要
    if (platform === 'win32' && !['DLLs', 'Lib', 'Scripts'].includes(entry.name)) continue;
    copyTree(from, to);
  }
}

function pruneTree(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (PRUNE_DIRS.has(entry.name)) {
        fs.rmSync(full, { recursive: true, force: true });
        continue;
      }
      pruneTree(full);
    } else if (entry.name.endsWith('.pyc') || entry.name.endsWith('.pyo')) {
      fs.rmSync(full, { force: true });
    }
  }
}

function resolvePythonDir(explicit) {
  if (explicit) {
    const dir = path.resolve(explicit);
    if (!fs.existsSync(dir)) throw new Error(`--python-dir not found: ${dir}`);
    return dir;
  }
  run('uv', ['python', 'install', '3.12'], { stdio: 'inherit' });
  const interpreter = run('uv', ['python', 'find', '3.12']).trim().split(/\r?\n/).pop();
  const binDir = path.dirname(interpreter);
  // uv python find 给的是解释器：POSIX 在 <root>/bin/python3，Windows 直接在 <root>/python.exe
  return path.basename(binDir).toLowerCase() === 'bin' ? path.dirname(binDir) : binDir;
}

function installPackages(pythonExe, requirementsPath) {
  // uv 下载的 standalone 解释器带 EXTERNALLY-MANAGED 标记（不是 venv），
  // 不加此参数会直接报错；目标若是普通 venv 该参数不产生副作用
  run('uv', ['pip', 'install', '--python', pythonExe, '--break-system-packages', '-r', requirementsPath], {
    stdio: 'inherit',
  });
}

// 在 CI 机房把 chromadb 默认 ONNX 模型下到归档里，用户端首次运行才不用等 79 MiB 的 S3 下载
const WARM_MODEL = `
import sys
from pathlib import Path

from chromadb.utils.embedding_functions import DefaultEmbeddingFunction
from chromadb.utils.embedding_functions.onnx_mini_lm_l6_v2 import ONNXMiniLM_L6_V2

ONNXMiniLM_L6_V2.DOWNLOAD_PATH = Path(sys.argv[1])
DefaultEmbeddingFunction()(["dsh-mem warmup"])
print("default embedding model ready:", ONNXMiniLM_L6_V2.DOWNLOAD_PATH)
`;

function warmModelCache(pythonExe, modelDir, cwd) {
  run(pythonExe, ['-c', WARM_MODEL, modelDir], {
    stdio: 'inherit',
    cwd,
    env: { ...process.env, PYTHONNOUSERSITE: '1', PYTHONPATH: '' },
  });
  const extracted = path.join(modelDir, 'onnx');
  const missing = MODEL_FILES.filter((name) => !fs.existsSync(path.join(extracted, name)));
  if (missing.length > 0) throw new Error(`chromadb model warm-up is incomplete, missing: ${missing.join(', ')}`);
  // 六个文件齐了 chromadb 就不再读 onnx.tar.gz，删掉省 79 MiB
  fs.rmSync(path.join(modelDir, 'onnx.tar.gz'), { force: true });
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function pythonEntry(platform) {
  return platform === 'win32' ? 'python/python.exe' : 'python/bin/python3';
}

function build({ platform, arch, outDir, version, pythonDir, warmModel = true }) {
  if (!PLATFORMS.has(platform)) throw new Error(`--platform must be one of ${[...PLATFORMS]}`);
  if (!ARCHES.has(arch)) throw new Error(`--arch must be one of ${[...ARCHES]}`);
  if (!outDir) throw new Error('--out is required');
  if (!version) throw new Error('--version is required');

  const out = path.resolve(outDir);
  fs.mkdirSync(out, { recursive: true });
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-chroma-runtime-'));
  const runtimeDir = path.join(staging, 'runtime');
  const bundlePython = path.join(runtimeDir, 'python');

  try {
    console.log(`[build] python dir: ${pythonDir ?? '(via uv)'}`);
    copyPython(resolvePythonDir(pythonDir), bundlePython, platform);
    pruneTree(bundlePython);
    console.log('[build] standalone python copied');

    const pythonExe = path.join(runtimeDir, pythonEntry(platform));
    installPackages(pythonExe, path.resolve(REQUIREMENTS));
    console.log('[build] chromadb installed');

    // 剪枝之后再装依赖，装完再剪一次，带走 site-packages 里新产生的 pyc
    pruneTree(bundlePython);

    fs.copyFileSync(path.resolve(BRIDGE), path.join(runtimeDir, 'chroma_bridge.py'));

    // 用暂存区的解释器自检：路径剪枝或依赖装错在这里就该炸，而不是等用户运行
    run(pythonExe, ['-c', 'import chromadb; print("chromadb", chromadb.__version__)'], {
      stdio: 'inherit',
      cwd: staging,
      env: { ...process.env, PYTHONNOUSERSITE: '1', PYTHONPATH: '' },
    });

    const cacheDir = path.join(runtimeDir, CACHE_DIR);
    if (warmModel) {
      warmModelCache(pythonExe, path.join(cacheDir, MODEL_NAME), staging);
      console.log(`[build] chromadb default model baked into ${CACHE_DIR}/${MODEL_NAME}`);
    }

    const file = `dsh-mem-v${cleanVersion(version)}-${platform}-${arch}.tar.gz`;
    const tarPath = path.join(out, file);
    const cacheEntries = fs.existsSync(cacheDir) ? [CACHE_DIR] : [];
    run('tar', ['-czf', tarPath, '-C', runtimeDir, 'python', 'chroma_bridge.py', ...cacheEntries], { stdio: 'inherit' });

    const asset = {
      platform,
      arch,
      file,
      sha256: sha256File(tarPath),
      size: fs.statSync(tarPath).size,
      python: pythonEntry(platform),
      runtimeVersion: cleanVersion(version),
    };
    const assetPath = path.join(out, `asset-${platform}-${arch}.json`);
    fs.writeFileSync(assetPath, `${JSON.stringify(asset, null, 2)}\n`);
    console.log(JSON.stringify({ ok: true, tarPath, ...asset }, null, 2));
    return asset;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function mergeManifests({ dir, baseUrl, version, outFile }) {
  if (!baseUrl) throw new Error('--base-url is required with --merge-manifests');
  if (!version) throw new Error('--version is required');
  const base = baseUrl.replace(/\/+$/, '');
  const assets = {};
  for (const name of fs.readdirSync(dir).filter((n) => /^asset-.*\.json$/.test(n)).sort()) {
    const asset = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    const key = `${asset.platform}-${asset.arch}`;
    if (assets[key]) throw new Error(`duplicate asset for ${key}`);
    assets[key] = {
      url: `${base}/${asset.file}`,
      sha256: asset.sha256,
      size: asset.size,
      python: asset.python,
    };
  }
  if (Object.keys(assets).length === 0) throw new Error(`no asset-*.json in ${dir}`);

  const manifest = { version: 1, runtimeVersion: cleanVersion(version), assets };
  const target = path.resolve(outFile ?? path.join(dir, 'runtime-manifest.json'));
  fs.writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[merge] ${Object.keys(assets).length} assets -> ${target}`);
  return manifest;
}

function main() {
  const argv = process.argv.slice(2);
  // 裸开关：本机无网调试时可以跳过 79 MiB 的模型预热
  const warmModel = !argv.includes('--no-warm-model');
  const opts = parseArgs(argv.filter((arg) => arg !== '--no-warm-model'));
  if (opts['merge-manifests']) {
    mergeManifests({
      dir: path.resolve(opts['merge-manifests']),
      baseUrl: opts['base-url'],
      version: opts.version,
      outFile: opts.out,
    });
    return;
  }
  build({
    platform: opts.platform,
    arch: opts.arch,
    outDir: opts.out,
    version: opts.version,
    pythonDir: opts['python-dir'],
    warmModel,
  });
}

try {
  main();
} catch (err) {
  console.error(`build-runtime: ${err.message}`);
  process.exit(1);
}
