import { readdirSync, statSync } from "node:fs";
import path from "node:path";

// `astro dev`(Windows)で記事を再アップロード(サムネ差し替え等)すると、
// `LocalImageUsedWrongly: ... Received ../_images/xxx.jpg` で記事ページが落ちることがある対策。
//
// 原因: 画像フィールド(image())は、Astroが`.astro/content-assets.mjs`(画像パス→importの対応表)
// で解決している。記事を書き換えると対応表は書き直されるが、Windowsではファイル監視が
// 書き込みを取りこぼすことがあり(Astro本体のコメントにも記載あり)、開発サーバーは古い
// 対応表を使い続ける。新しい画像が対応表に無いため、パス文字列のまま`getImage()`に渡って落ちる。
//
// 対策: リクエストのたびに対応表とデータストアの更新時刻を確認し、変わっていれば
// 該当モジュールを開発サーバーのキャッシュから捨てて読み直させる(開発時のみ)。
//
// さらに、Windowsでは記事ファイル(.mdx)の「追加」自体を監視が取りこぼし、新しく投稿した記事が
// 開発サーバーに一切現れないことがある。そのためリクエスト時に`src/content`以下の記事ファイルを
// 自前で走査し、追加・更新・削除があればファイル監視のイベントとして流し直してAstroに再同期させ、
// 同期(data-store.jsonの更新)を少し待ってからページを返す。
const WATCHED_FILES = ["content-assets.mjs", "data-store.json"];
const CONTENT_EXT = /\.(md|mdx)$/;
const SCAN_INTERVAL_MS = 1000;
const SYNC_WAIT_MS = 5000;
const MODULE_IDS = ["\0astro:asset-imports", "\0astro:data-layer-content"];

function invalidate(server, files) {
  const timestamp = Date.now();
  for (const environment of Object.values(server.environments)) {
    const graphModules = new Set();
    for (const id of MODULE_IDS) {
      const mod = environment.moduleGraph.getModuleById(id);
      if (mod) graphModules.add(mod);
    }
    for (const file of files) {
      for (const mod of environment.moduleGraph.getModulesByFile(file) ?? []) {
        graphModules.add(mod);
      }
    }
    for (const mod of graphModules) {
      environment.moduleGraph.invalidateModule(mod, undefined, timestamp, true);
    }

    const evaluated = environment.runner?.evaluatedModules;
    if (!evaluated) continue;
    const runnerModules = new Set();
    for (const id of MODULE_IDS) {
      const mod = evaluated.getModuleById(id);
      if (mod) runnerModules.add(mod);
    }
    for (const file of files) {
      for (const mod of evaluated.getModulesByFile(file) ?? []) {
        runnerModules.add(mod);
      }
    }
    for (const mod of runnerModules) {
      evaluated.invalidateModule(mod);
    }
  }
}

function scanContent(dir, out = new Map()) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // 画像置き場は記事ファイルを含まないので走査しない(数千ファイルあり遅くなる)
      if (entry.name !== "_images") scanContent(full, out);
    } else if (CONTENT_EXT.test(entry.name)) {
      try {
        out.set(full, statSync(full).mtimeMs);
      } catch {
        // 走査中に消えたファイルは無視
      }
    }
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function contentAssetRefresh() {
  return {
    name: "content-asset-refresh",
    apply: "serve",
    configureServer(server) {
      const dotAstroDir = path.join(server.config.root, ".astro");
      const files = WATCHED_FILES.map((f) => path.join(dotAstroDir, f));
      const lastMtimes = new Map();

      const readMtimes = () =>
        files.map((f) => {
          try {
            return statSync(f).mtimeMs;
          } catch {
            return 0;
          }
        });
      readMtimes().forEach((m, i) => {
        lastMtimes.set(files[i], m);
      });

      const contentDir = path.join(server.config.root, "src", "content");
      let knownContent = scanContent(contentDir);
      let lastScan = Date.now();

      // 監視が取りこぼした記事ファイルの追加・更新・削除を検出し、監視イベントとして流し直す。
      // 流し直したらtrue。
      const replayMissedContentChanges = () => {
        if (Date.now() - lastScan < SCAN_INTERVAL_MS) return false;
        lastScan = Date.now();
        const current = scanContent(contentDir);
        let emitted = false;
        for (const [file, mtime] of current) {
          const prev = knownContent.get(file);
          if (prev === undefined) {
            server.watcher.emit("add", file);
            emitted = true;
          } else if (prev !== mtime) {
            server.watcher.emit("change", file);
            emitted = true;
          }
        }
        for (const file of knownContent.keys()) {
          if (!current.has(file)) {
            server.watcher.emit("unlink", file);
            emitted = true;
          }
        }
        knownContent = current;
        return emitted;
      };

      const dataStoreFile = files[WATCHED_FILES.indexOf("data-store.json")];
      const waitForContentSync = async (before) => {
        const deadline = Date.now() + SYNC_WAIT_MS;
        while (Date.now() < deadline) {
          await sleep(100);
          try {
            if (statSync(dataStoreFile).mtimeMs !== before) return;
          } catch {
            // まだ無ければ待つ
          }
        }
      };

      server.middlewares.use(async (_req, _res, next) => {
        try {
          if (replayMissedContentChanges()) {
            let before = 0;
            try {
              before = statSync(dataStoreFile).mtimeMs;
            } catch {
              // 無ければ0のまま
            }
            await waitForContentSync(before);
          }
        } catch (error) {
          // 補助的な処理なので、失敗してもページ表示は止めない
          server.config.logger.warn(`[content-asset-refresh] ${error}`);
        }
        const mtimes = readMtimes();
        const changed = mtimes.some((m, i) => m !== lastMtimes.get(files[i]));
        if (changed) {
          mtimes.forEach((m, i) => {
            lastMtimes.set(files[i], m);
          });
          invalidate(server, files);
        }
        next();
      });
    },
  };
}
