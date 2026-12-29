"""Builds the picture-matching index for Chaundoo Card Scan.

English cards come from the free TCGdex catalog. Japanese cards come from TCGplayer's Pokémon Japan line (index/tcgj, made by
build_specials.py: every set, deck and promo since 1996, ids "tj-<productId>"), plus any TCGdex card TCGplayer doesn't have.
For every card picture it runs the
DINOv2-small image model (same ONNX file the site runs in the browser), reduces the
fingerprint to 128 numbers and saves:
  index/pca.bin      float32: mean (768) + projection (768 x 128)
  index/{lang}.bin   int8: one 128-number fingerprint per card
  index/{lang}.json  card list in the same order: [id, name, localId, imagePath]; Japanese TCGplayer cards are
                     ["tj-<productId>", English name, number, "", groupId], English TCGplayer-only cards ["te-…"] alike (picture = TCGplayer's product photo)
  index/info.json    build info
Fingerprints already computed are reused from cache/ (actions/cache), so weekly runs
only process new cards.
"""
import glob, hashlib, io, json, os, re, sys, time
from concurrent.futures import ThreadPoolExecutor
import numpy as np, requests, onnxruntime as ort
from PIL import Image

API = 'https://api.tcgdex.net/v2/'
ASSETS = 'https://assets.tcgdex.net/'
MODEL_URL = 'https://huggingface.co/Xenova/dinov2-small/resolve/main/onnx/model_quantized.onnx'
LANGS = os.environ.get('LANGS', 'en,ja').split(',')
D = 128
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
os.makedirs('index', exist_ok=True); os.makedirs('cache', exist_ok=True)
S = requests.Session(); S.headers['User-Agent'] = 'chaundoo-card-scan-index (github.com/Chaundoo/card-scan)'

def get(url, tries=6, **kw):
    for i in range(tries):
        try:
            r = S.get(url, timeout=30, **kw)
            if r.status_code in (403, 404): return None
            r.raise_for_status(); return r
        except Exception as e:
            if i == tries - 1: print('  fail', url, e); return None
            time.sleep(3 * (i + 1))

def prep(im):
    im = im.convert('RGB').resize((224, 224), Image.BILINEAR)
    a = (np.asarray(im, np.float32) / 255.0 - MEAN) / STD
    return a.transpose(2, 0, 1)

ART = (0.08, 0.10, 0.84, 0.42)  # artwork window: x, y, w, h (fractions of the card)
def art_crop(im):
    im = im.convert('RGB'); W, H = im.size; x, y, w, h = ART
    return im.crop((int(W * x), int(H * y), int(W * (x + w)), int(H * (y + h))))

def feats(h):  # h: [b,257,384] -> [b,768]  (CLS + mean of patches, each L2-normalised)
    cls = h[:, 0]; pm = h[:, 1:].mean(1)
    cls = cls / np.linalg.norm(cls, axis=1, keepdims=True); pm = pm / np.linalg.norm(pm, axis=1, keepdims=True)
    return np.concatenate([cls, pm], 1).astype(np.float32)

model_path = 'cache/model_quantized.onnx'
if not os.path.exists(model_path):
    print('downloading model'); open(model_path, 'wb').write(get(MODEL_URL).content)
so = ort.SessionOptions(); so.intra_op_num_threads = os.cpu_count() or 4
sess = ort.InferenceSession(model_path, so, providers=['CPUExecutionProvider'])

def fetch_img(path):
    m = re.search(r'tcgplayer\.com/product/(\d+)_', path)
    if m: path = 'tcg:' + m.group(1)  # try every size TCGplayer has
    if path.startswith('tcg:'):
        for size in ('_400w.jpg', '_in_1000x1000.jpg', '_200w.jpg'):
            r = get(f'https://tcgplayer-cdn.tcgplayer.com/product/{path[4:]}{size}', tries=3)
            if r is not None and r.content:
                try:
                    im = Image.open(io.BytesIO(r.content)).convert('RGB')
                    if im.size[0] > 60: return im
                except Exception: pass
        return None
    if path.startswith('http'):
        r = get(path, tries=5)
        try: return Image.open(io.BytesIO(r.content)) if r is not None else None
        except Exception: return None
    for ext in ('low.webp', 'low.png', 'high.webp'):
        r = get(ASSETS + path + '/' + ext, tries=5)
        if r is not None and r.content:
            try: return Image.open(io.BytesIO(r.content))
            except Exception: pass
    return None

PTCG = 'https://api.pokemontcg.io/v2/'
def nnum(n): 
    import re; n = str(n or '').upper().replace(' ', ''); return re.sub(r'^([A-Z-]*)0*(\d)', r'\1\2', n)
def nname(n):
    import re; return re.sub(r'[^a-z0-9]', '', (n or '').lower())
def fill_missing(cards):
    """TCGdex has no picture for some sets (Galarian Gallery, Shiny Vault, promos...). Borrow pokemontcg.io's."""
    miss = [c for c in cards if not c.get('image')]
    if not miss: return
    r = get(PTCG + 'sets?pageSize=250')
    if r is None: print('pokemontcg.io sets unavailable'); return
    psets = r.json()['data']; by_id = {p['id']: p for p in psets}; by_name = {nname(p['name']): p for p in psets}
    def map_set(st):
        import re
        sid = st['id']; cands = [sid, sid.replace('.', 'pt'), sid.replace('.', ''), re.sub(r'([a-z])0+(\d)', r'\1\2', sid).replace('.', 'pt')]
        for c in cands:
            if c in by_id: return by_id[c]
        return by_name.get(nname(st['name']))
    groups = {}
    for c in miss: groups.setdefault(c['_set']['id'], []).append(c)
    filled = 0
    for sid, cl in groups.items():
        ps = map_set(cl[0]['_set'])
        if not ps: continue
        rr = get(PTCG + 'cards?q=set.id:' + ps['id'] + '&select=number,name,images&pageSize=250')
        if rr is None: continue
        pm = {nnum(x['number']): x['images']['small'] for x in rr.json()['data'] if x.get('images')}
        for c in cl:
            u = pm.get(nnum(c['localId']))
            if u: c['image'] = u; filled += 1
        time.sleep(0.3)
    print('filled from pokemontcg.io', filled, 'of', len(miss))

FOIL = re.compile(r'\s*[(\[][^)\]]*(?:mirror|pattern|holo)[^)\]]*[)\]]', re.I)
def tcg_japan():
    """Japanese singles from TCGplayer. Foil versions of one card (Mirror Holofoil, Poke Ball Pattern…) share its picture:
    one entry, the plain version. The site lists the others under Printing."""
    if not os.path.exists('index/tcgj/groups.json'): return [], set()
    groups = json.load(open('index/tcgj/groups.json')); by = {}
    for f in sorted(glob.glob('index/tcgj/g[0-9]*.json')):
        for pid, name, num, gid, *nopic in json.load(open(f)):
            if nopic: continue
            k = (gid, num, FOIL.sub('', name)) if num else pid
            plain = not FOIL.search(name)
            if k not in by or (plain and not by[k][1]): by[k] = ((pid, name, num, gid), plain)
    out, have = [], set()
    for (pid, name, num, gid), _ in by.values():
        out.append({'id': f'tj-{pid}', 'name': name, 'localId': num, 'image': f'tcg:{pid}', 'gid': gid})
        code = groups[str(gid)][1].lower()
        if code and num: have.add((code, nnum(num.split('/')[0])))
    print('TCGplayer Japan', len(out), 'cards')
    return out, have

# ---- English cards from TCGplayer (index/tcgp, made by build_specials.py) ----
TE_SKIP = re.compile(r'jumbo|code card|league|championship|miscellaneous|deck exclusive|prize pack|professor|trick or trade|countdown|player placement|best of|trainer kit|battle academy|world collection', re.I)
def tkey(n):  # must match tcgKey() in index.html
    import unicodedata
    n = re.sub(r'[(\[][^)\]]*[)\]]', ' ', str(n or '').split(' - ')[0]); n = re.sub(r'δ|\bdelta\b|\blv\.?\s?x\b|[★☆]', ' ', n, flags=re.I); n = re.sub(r'\s+star\s*$', ' ', n, flags=re.I)
    return re.sub(r'[^a-z0-9]', '', ''.join(c for c in unicodedata.normalize('NFD', n.lower()) if not unicodedata.combining(c)))
def swords(n): return {w for w in re.split(r'[^a-z0-9]+', str(n or '').lower().replace('é', 'e').replace('&', ' and ')) if len(w) > 1 and not re.fullmatch(r'ex|pokemon|the|and|promos?|black|star|set|series|cards?', w)}
def tcg_english(cards):
    """Fills in TCGplayer's photo where the catalog has none (Mega Evolution promos, Skyridge…), and returns the cards the
    catalog doesn't list at all (Rayquaza GX 177a/168 and the other alternate-art promos), ids "te-<productId>"."""
    if not os.path.exists('index/tcgp/groups.json'): return []
    G = json.load(open('index/tcgp/groups.json')); rows = {}
    for f in glob.glob('index/tcgp/*.json'):
        if f.endswith('groups.json'): continue
        for r in json.load(open(f)): rows[r[0]] = r
    byn, bycat = {}, {}
    for r in rows.values(): byn.setdefault((tkey(r[1]), nnum(str(r[2]).split('/')[0])), []).append(r)
    for c in cards: bycat.setdefault(nnum(c['localId']), []).append(c)
    counts = lambda c: [str(x) for x in ((c['_set'].get('cardCount') or {}).get('official'), (c['_set'].get('cardCount') or {}).get('total')) if x]
    filled = 0
    for c in cards:
        if c.get('image') or not c.get('localId'): continue
        best = None; mine = swords(c['_set'].get('name'))
        for r in byn.get((tkey(c['name']), nnum(c['localId'])), []):
            b = (str(r[2]).split('/') + [''])[1]; g = G.get(str(r[3]), '')
            if b.isdigit() and counts(c) and b.lstrip('0') not in counts(c): continue
            sc = 2 * len(mine & swords(g)) + (1 if not re.search(r'[(\[]', r[1]) else 0) - (3 if TE_SKIP.search(g) else 0)
            if best is None or sc > best[0]: best = (sc, r[0])
        if best and best[0] >= 0: c['image'] = f'https://tcgplayer-cdn.tcgplayer.com/product/{best[1]}_200w.jpg'; filled += 1
    out = []
    for r in rows.values():
        g = G.get(str(r[3]), ''); a, b = (str(r[2]).split('/') + [''])[:2]; k = tkey(r[1])
        if not a or len(k) < 3 or TE_SKIP.search(g): continue
        gw = swords(g); known = False
        for c in bycat.get(nnum(a), []):
            ck = tkey(c['name'])
            if not (ck and (ck in k or k in ck or ck[:4] == k[:4])): continue
            nm = c['_set'].get('name') or ''; share = bool(swords(nm) & gw)
            if re.match(r'[A-Z]{2,}\d', nnum(a)): known = True
            elif b.isdigit() and counts(c): known = b.lstrip('0') in counts(c) or share
            else: known = bool(b) or not re.search('promo', g, re.I) or bool(re.search('promo', nm, re.I)) or share
            if known: break
        if not known: out.append({'id': f'te-{r[0]}', 'name': r[1], 'localId': r[2], 'image': f'tcg:{r[0]}', 'gid': r[3]})
    print('TCGplayer English: photos filled in', filled, '| cards the catalog lacks', len(out))
    return out

all_meta, all_raw, all_art = {}, {}, {}
for lang in LANGS:
    cache_f = f'cache/raw_{lang}.npz'; cache_a = f'cache/raw_{lang}_art.npz'
    cached, cached_a = {}, {}
    if os.path.exists(cache_f):
        z = np.load(cache_f, allow_pickle=True); cached = dict(zip(z['ids'].tolist(), z['vecs']))
    if os.path.exists(cache_a):
        z = np.load(cache_a, allow_pickle=True); cached_a = dict(zip(z['ids'].tolist(), z['vecs']))
    print(lang, 'cached', len(cached), 'art cached', len(cached_a))
    sets = get(API + lang + '/sets').json()
    cards = []
    def set_cards(s):
        r = get(API + lang + '/sets/' + s['id'])
        return (r.json().get('cards') or []) if r is not None else []
    with ThreadPoolExecutor(8) as ex:
        for cl, st in zip(ex.map(set_cards, sets), sets):
            for c in cl: c['_set'] = st
            cards += cl
    seen = set(); cards = [c for c in cards if not (c['id'] in seen or seen.add(c['id']))]
    known = {}
    for kf in (f'scripts/known_images_{lang}.json', f'cache/known_images_{lang}.json'):
        if os.path.exists(kf): known.update(json.load(open(kf)))
    if os.path.exists(f'index/{lang}.json'):
        for m in json.load(open(f'index/{lang}.json')):
            if m[3] and 'tcgplayer-cdn' not in m[3]: known.setdefault(m[0], m[3])
    if lang == 'en': fill_missing(cards)
    for c in cards:
        if not c.get('image') and c['id'] in known:
            k = known[c['id']]; c['image'] = k if k.startswith('http') else ASSETS + k
    for c in cards:
        if c.get('image') and 'tcgplayer-cdn' not in c['image']: known[c['id']] = c['image'].replace(ASSETS, '')
    json.dump(known, open(f'cache/known_images_{lang}.json', 'w'), separators=(',', ':'))
    if lang == 'en': cards += tcg_english(cards)
    if lang == 'ja':
        tj, have = tcg_japan()
        if len(tj) > 5000:
            cards = tj + [c for c in cards if c.get('image') and (c['id'].rsplit('-', 1)[0].lower(), nnum(c['localId'])) not in have]
    cards = [c for c in cards if c.get('image') and '/tcgp/' not in c['image']]  # skip TCG Pocket (digital only)
    print(lang, 'cards with pictures', len(cards))
    todo = [c for c in cards if c['id'] not in cached or c['id'] not in cached_a]
    print(lang, 'new to fingerprint', len(todo))
    def save():
        np.savez(cache_f, ids=np.array(list(cached.keys()), dtype=object), vecs=np.stack(list(cached.values())))
        np.savez(cache_a, ids=np.array(list(cached_a.keys()), dtype=object), vecs=np.stack(list(cached_a.values())))
    t0 = time.time()
    with ThreadPoolExecutor(8) as ex:
        for b in range(0, len(todo), 32):
            batch = todo[b:b + 32]
            imgs = list(ex.map(lambda c: fetch_img(c['image'].replace(ASSETS, '')), batch))
            ok = [(c, im) for c, im in zip(batch, imgs) if im is not None]
            if not ok: continue
            hf = sess.run(None, {'pixel_values': np.stack([prep(im) for _, im in ok])})[0]
            ha = sess.run(None, {'pixel_values': np.stack([prep(art_crop(im)) for _, im in ok])})[0]
            for (c, _), vf, va in zip(ok, feats(hf), feats(ha)):
                cached[c['id']] = vf.astype(np.float16); cached_a[c['id']] = va.astype(np.float16)
            if (b // 32) % 20 == 0:
                print(f'  {lang} {b + len(batch)}/{len(todo)}  {time.time() - t0:.0f}s', flush=True); save()
    if cached: save()
    meta = [[c['id'], c['name'], c['localId'], '', c['gid']] if 'gid' in c else [c['id'], c['name'], c['localId'], c['image'].replace(ASSETS, '')] for c in cards if c['id'] in cached]
    all_meta[lang] = meta
    all_raw[lang] = np.stack([cached[m[0]].astype(np.float32) for m in meta])
    all_art[lang] = np.stack([cached_a[m[0]].astype(np.float32) if m[0] in cached_a else np.full(768, np.nan, np.float32) for m in meta])

def fit(raws, path):
    X = np.concatenate(list(raws.values())); X = X[~np.isnan(X).any(1)]; mu = X.mean(0)
    rng = np.random.default_rng(0)
    samp = X[rng.choice(len(X), min(len(X), 30000), replace=False)] - mu
    _, _, Vt = np.linalg.svd(samp, full_matrices=False)
    W = Vt[:D].T.astype(np.float32)  # 768 x 128
    with open(path, 'wb') as f: f.write(mu.astype(np.float32).tobytes()); f.write(W.tobytes())
    return mu, W
def write(raw, mu, W, path):
    bad = np.isnan(raw).any(1); raw = np.nan_to_num(raw)
    P = (raw - mu) @ W
    P /= np.linalg.norm(P, axis=1, keepdims=True) + 1e-8
    P[bad] = 0  # no artwork fingerprint: the site falls back to the whole-card score
    open(path, 'wb').write(np.clip(np.round(P * 127), -127, 127).astype(np.int8).tobytes())
# The projection is kept between runs (bump FIT to redo it): refitting it changed every fingerprint file each week, and each
# phone then downloaded all of them again. Now a phone only fetches the files whose content really changed ("v" below).
FIT = 2
old = json.load(open('index/info.json')) if os.path.exists('index/info.json') else {}
if old.get('fit') == FIT and os.path.exists('index/pca.bin') and os.path.exists('index/pca_art.bin'):
    def load(p): f = np.fromfile(p, np.float32); return f[:768], f[768:].reshape(768, D)
    mu, W = load('index/pca.bin'); mua, Wa = load('index/pca_art.bin')
else:
    mu, W = fit(all_raw, 'index/pca.bin'); mua, Wa = fit(all_art, 'index/pca_art.bin')
info = {'fit': FIT, 'model': MODEL_URL, 'dims': D, 'built': time.strftime('%Y-%m-%dT%H%M'), 'art': list(ART), 'counts': {}}
for lang in all_raw:
    write(all_raw[lang], mu, W, f'index/{lang}.bin'); write(all_art[lang], mua, Wa, f'index/{lang}_art.bin')
    json.dump(all_meta[lang], open(f'index/{lang}.json', 'w'), ensure_ascii=False, separators=(',', ':'))
    info['counts'][lang] = len(all_meta[lang])
info['v'] = {f: hashlib.sha1(open('index/' + f, 'rb').read()).hexdigest()[:10]
             for f in ['pca.bin', 'pca_art.bin'] + [l + x for l in all_raw for x in ('.bin', '_art.bin', '.json')]}
if old.get('v') == info['v']: info['built'] = old['built']
json.dump(info, open('index/info.json', 'w'), indent=1)
print('done', info)
