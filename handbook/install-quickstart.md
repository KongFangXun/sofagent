# INSTALL

六仓手敲安装步骤（不用脚本时）。中文段在前，英文段在后；每行命令可独立复制执行。脚本路线与完整说明见 [install-guide.md](install-guide.md)。
Manual install steps for the six repositories (no script). Chinese first, English second; every command stands alone.
Script route and full guide: [install-guide.en.md](install-guide.en.md).

## 1. 中文

### 布局（六仓平铺同一父目录，不嵌套）

```text
<父目录>/
├── sofagent/            主仓 —— 零 npm 依赖，无需动作
├── sofagent-s1a/        —— npm install
├── sofagent-seal/       —— npm install && npm run build
├── sofagent-s1m/        —— 无 package.json，无需动作
├── sofagent-ratchet/    —— 无 package.json，无需动作
└── sofagent-fdeing/     —— 无 package.json，无需动作
```

### 拉取（六行，主仓第一）

```sh
git clone https://github.com/KongFangXun/sofagent.git
git clone https://github.com/KongFangXun/sofagent-s1a.git
git clone https://github.com/KongFangXun/sofagent-seal.git
git clone https://github.com/KongFangXun/sofagent-s1m.git
git clone https://github.com/KongFangXun/sofagent-ratchet.git
git clone https://github.com/KongFangXun/sofagent-fdeing.git
```

### 构建与安装（两行；其余三仓无需动作）

```sh
cd sofagent-seal && npm install --no-audit --no-fund && npm run build
cd sofagent-s1a && npm install --no-audit --no-fund
```

`sofagent-s1m` / `sofagent-ratchet` / `sofagent-fdeing` 无 `package.json`，无需动作；主仓 `sofagent` 零 npm 依赖，无需动作。

## 2. English

### Layout (six repositories flat in one parent directory, no nesting)

```text
<parent>/
├── sofagent/            main repo — zero npm deps, nothing to do
├── sofagent-s1a/        — npm install
├── sofagent-seal/       — npm install && npm run build
├── sofagent-s1m/        — no package.json, nothing to do
├── sofagent-ratchet/    — no package.json, nothing to do
└── sofagent-fdeing/     — no package.json, nothing to do
```

### Pull (six lines, main repo first)

```sh
git clone https://github.com/KongFangXun/sofagent.git
git clone https://github.com/KongFangXun/sofagent-s1a.git
git clone https://github.com/KongFangXun/sofagent-seal.git
git clone https://github.com/KongFangXun/sofagent-s1m.git
git clone https://github.com/KongFangXun/sofagent-ratchet.git
git clone https://github.com/KongFangXun/sofagent-fdeing.git
```

### Build and install (two lines; the other three repositories need nothing)

```sh
cd sofagent-seal && npm install --no-audit --no-fund && npm run build
cd sofagent-s1a && npm install --no-audit --no-fund
```

`sofagent-s1m` / `sofagent-ratchet` / `sofagent-fdeing` have no `package.json` and need nothing;
the main repo `sofagent` has zero npm deps and needs nothing.
