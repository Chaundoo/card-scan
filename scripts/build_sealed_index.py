"""Picture index for the Sealed tab's scanner (snap a booster box, pack, ETB, bundle, tin…).

For every product in index/sealed/{en,ja}.json it downloads TCGplayer's product picture, runs the same DINOv2-small
model the site runs in the browser, and saves (all under index/sealed/):
  pca.bin        float32: mean (768) + projection (768 x 128), fit on sealed pictures
  {lang}.bin     int8: 128-number fingerprints, several per product (whole picture + centre crops, so a photo of the
                 front of a box still lands near a catalog picture shot at an angle)
  {lang}_pic.json [[productId, firstRow, rowCount], ...] in the same order as the fingerprints
  pics.json      build info
Fingerprints already computed are kept in cache/ between runs, so weekly runs only fetch new products.
"""
import io, json, os, time
from concurrent.futures import ThreadPoolExecutor
import numpy as np, requests, onnxruntime as ort
from PIL import Image

MODEL_URL = 'https://huggingface.co/Xenova/dinov2-small/resolve/main/onnx/model_quantized.onnx'
D = 128
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
# crops (x, y, w, h) of each catalog picture: whole thing, then tighter on the product's middle
CROPS = [(0, 0, 1, 1), (.1, .1, .8, .8), (.2, .15, .6, .6)]
os.makedirs('cache', exist_ok=True)
S = requests.Session(); S.headers['User-Agent'] = 'chaundoo-card-scan-index (github.com/Chaundoo/card-scan)'


def get(url, tries=4):
    for i in range(tries):
        try:
            r = S.get(url, timeout=30)
            if r.status_code in (403, 404): return None
            r.raise_for_status(); return r
        except Exception as e:
            if i == tries - 1: print('  fail', url, e); return None
            time.sleep(2 * (i + 1))


def pic(pid):
    for size in ('_in_400x400.jpg', '_400w.jpg', '_200w.jpg'):
        r = get(f'https://tcgplayer-cdn.tcgplayer.com/product/{pid}{size}')
        if r is not None and r.content:
            try:
                im = Image.open(io.BytesIO(r.content)).convert('RGB')
                if im.size[0] > 40: return im
            except Exception: pass
    return None


def flatten(im):
    """Catalog pictures sit on white: square them on a neutral grey so the background weighs less."""
    W, H = im.size; s = max(W, H)
    bg = Image.new('RGB', (s, s), (128, 128, 128)); bg.paste(im, ((s - W) // 2, (s - H) // 2)); return bg


def prep(im, c):
    W, H = im.size; x, y, w, h = c
    im = im.crop((int(W * x), int(H * y), int(W * (x + w)), int(H * (y + h)))).resize((224, 224), Image.BILINEAR)
    a = (np.asarray(im, np.float32) / 255.0 - MEAN) / STD
    return a.transpose(2, 0, 1)


def feats(h):  # same as the site: CLS + mean of patches, each L2-normalised
    cls = h[:, 0]; pm = h[:, 1:].mean(1)
    cls = cls / np.linalg.norm(cls, axis=1, keepdims=True); pm = pm / np.linalg.norm(pm, axis=1, keepdims=True)
    return np.concatenate([cls, pm], 1).astype(np.float32)


model_path = 'cache/model_quantized.onnx'
if not os.path.exists(model_path):
    print('downloading model'); open(model_path, 'wb').write(get(MODEL_URL).content)
so = ort.SessionOptions(); so.intra_op_num_threads = os.cpu_count() or 4
sess = ort.InferenceSession(model_path, so, providers=['CPUExecutionProvider'])

raws, metas = {}, {}
for lang in ('en', 'ja'):
    f = f'index/sealed/{lang}.json'
    if not os.path.exists(f): print('no', f); continue
    items = json.load(open(f))['items']
    cf = f'cache/sealed_{lang}.npz'; cached = {}
    if os.path.exists(cf):
        z = np.load(cf, allow_pickle=True); cached = {int(k): v for k, v in zip(z['ids'].tolist(), z['vecs'])}
    todo = [it[0] for it in items if it[0] not in cached]
    print(lang, len(items), 'products,', len(cached), 'cached,', len(todo), 'to fetch')
    t0 = time.time()
    with ThreadPoolExecutor(8) as ex:
        for b in range(0, len(todo), 32):
            batch = todo[b:b + 32]
            ims = list(ex.map(pic, batch))
            ok = [(p, flatten(im)) for p, im in zip(batch, ims) if im is not None]
            for p, im in zip(batch, ims):
                if im is None: cached[p] = np.zeros((0, 768), np.float16)  # no picture: don't retry every week
            if not ok: continue
            x = np.stack([prep(im, c) for _, im in ok for c in CROPS])
            v = feats(sess.run(None, {'pixel_values': x})[0]).reshape(len(ok), len(CROPS), 768)
            for (p, _), vv in zip(ok, v): cached[p] = vv.astype(np.float16)
            if (b // 32) % 10 == 0:
                print(f'  {lang} {b + len(batch)}/{len(todo)}  {time.time() - t0:.0f}s', flush=True)
                np.savez(cf, ids=np.array(list(cached.keys()), dtype=object), vecs=np.array(list(cached.values()), dtype=object))
    np.savez(cf, ids=np.array(list(cached.keys()), dtype=object), vecs=np.array(list(cached.values()), dtype=object))
    meta, rows = [], []
    for it in items:
        v = cached.get(it[0])
        if v is None or not len(v): continue
        meta.append([it[0], len(rows), len(v)]); rows.extend(v.astype(np.float32))
    if rows: raws[lang] = np.stack(rows); metas[lang] = meta

if raws:
    X = np.concatenate(list(raws.values())); mu = X.mean(0)
    rng = np.random.default_rng(0)
    samp = X[rng.choice(len(X), min(len(X), 30000), replace=False)] - mu
    _, _, Vt = np.linalg.svd(samp, full_matrices=False)
    W = Vt[:D].T.astype(np.float32)
    with open('index/sealed/pca.bin', 'wb') as f: f.write(mu.astype(np.float32).tobytes()); f.write(W.tobytes())
    info = {'built': time.strftime('%Y-%m-%dT%H%M'), 'dims': D, 'crops': CROPS, 'counts': {}}
    for lang, raw in raws.items():
        P = (raw - mu) @ W; P /= np.linalg.norm(P, axis=1, keepdims=True) + 1e-8
        open(f'index/sealed/{lang}.bin', 'wb').write(np.clip(np.round(P * 127), -127, 127).astype(np.int8).tobytes())
        # "hub" score per product: how close it sits to everything else (plain cases, displays, generic tins look like
        # half the catalog). The site subtracts part of it, so those stop winning every photo.
        owner = np.zeros(len(P), np.int64)
        for i, (_, st, cn) in enumerate(metas[lang]): owner[st:st + cn] = i
        rowhub = np.zeros(len(P), np.float32)
        for a in range(0, len(P), 1024):
            Sm = P[a:a + 1024] @ P.T
            Sm[owner[a:a + 1024, None] == owner[None, :]] = -1
            rowhub[a:a + 1024] = np.sort(Sm, 1)[:, -10:].mean(1)
        for m in metas[lang]: m.append(round(float(rowhub[m[1]:m[1] + m[2]].max()), 3))
        json.dump(metas[lang], open(f'index/sealed/{lang}_pic.json', 'w'), separators=(',', ':'))
        info['counts'][lang] = len(metas[lang])
    json.dump(info, open('index/sealed/pics.json', 'w'), indent=1)
    print('done', info)
