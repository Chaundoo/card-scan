"""Scores test photos against the picture index: where does the right card rank?"""
import io, json, numpy as np, requests, onnxruntime as ort
from PIL import Image
import importlib.util, sys
RAW = 'https://raw.githubusercontent.com/Chaundoo/card-scan/test-assets/'
TESTS = [('mew.jpg', 'bw11-RC24', 'en'), ('gg10.jpg', 'swsh12.5gg-GG10', 'en'), ('wotc.jpg', 'basep-8', 'en'),
         ('tenta.jpg', 'ecard2-H26', 'en'), ('giratina.jpg', 'sm8-97', 'en'), ('darkzard_jp.jpg', 'base5-4', 'en')]
MEAN = np.array([0.485, 0.456, 0.406], np.float32); STD = np.array([0.229, 0.224, 0.225], np.float32)
ART = json.load(open('index/info.json'))['art']
sess = ort.InferenceSession('cache/model_quantized.onnx', providers=['CPUExecutionProvider'])
def prep(im): a = (np.asarray(im.convert('RGB').resize((224, 224), Image.BILINEAR), np.float32) / 255 - MEAN) / STD; return a.transpose(2, 0, 1)
def feats(h):
    cls = h[:, 0]; pm = h[:, 1:].mean(1)
    cls /= np.linalg.norm(cls, axis=1, keepdims=True); pm /= np.linalg.norm(pm, axis=1, keepdims=True)
    return np.concatenate([cls, pm], 1)
def load_pca(p): f = np.fromfile(p, np.float32); return f[:768], f[768:].reshape(768, 128)
def proj(v, mu, W): p = (v - mu) @ W; return p / np.linalg.norm(p, axis=-1, keepdims=True)
def crop(im, x, y, w, h): W_, H_ = im.size; return im.crop((int(W_ * x), int(H_ * y), int(W_ * (x + w)), int(H_ * (y + h))))
mu, W = load_pca('index/pca.bin'); mua, Wa = load_pca('index/pca_art.bin')
idx = {}
for lang in ('en', 'ja'):
    meta = json.load(open(f'index/{lang}.json')); ids = [m[0] for m in meta]
    full = np.fromfile(f'index/{lang}.bin', np.int8).reshape(-1, 128).astype(np.float32) / 127
    art = np.fromfile(f'index/{lang}_art.bin', np.int8).reshape(-1, 128).astype(np.float32) / 127
    idx[lang] = (ids, full, art)
CROPS = [(0, 0, 1, 1), (.08, .06, .84, .88), (.15, .12, .7, .76)]
print('photo | full | art | avg(full,art) | max-crop combo')
for fn, want, lang in TESTS:
    im = Image.open(io.BytesIO(requests.get(RAW + fn, timeout=30).content)).convert('RGB')
    ids, full, art = idx[lang]
    if want not in ids: print(fn, 'not in index'); continue
    t = ids.index(want)
    qf = proj(feats(sess.run(None, {'pixel_values': np.stack([prep(crop(im, *c)) for c in CROPS])})[0]), mu, W)
    WINDOWS = [tuple(ART), (.08, .14, .84, .40), (.10, .18, .80, .38), (.12, .22, .76, .36)]  # art sits lower on old Japanese cards
    arts = [crop(crop(im, *c), *w) for c in CROPS for w in WINDOWS]
    qa = proj(feats(sess.run(None, {'pixel_values': np.stack([prep(a) for a in arts])})[0]), mua, Wa)
    sf = (full @ qf.T).max(1); sa = (art @ qa.T).max(1)
    def rank(s): return int((s > s[t]).sum()) + 1
    sa1 = (art @ qa[::len(WINDOWS)].T).max(1)  # fixed window only
    combos = {'full': sf, 'art1': sa1, 'artN': sa, 'avg1': (sf + sa1) / 2, 'avgN': (sf + sa) / 2, 'w.6artN': .4 * sf + .6 * sa}
    print(fn, ' | '.join(f'{k}: #{rank(v)} ({v[t]:.2f})' for k, v in combos.items()))


"""Japanese check: turn catalog pictures into rough "phone photos" (tilt, background, dim light, glare, blur) and scan them the
way the site does, against English and Japanese together. Prints how often the right card is #1 / in the first 4."""
import random
from PIL import ImageEnhance, ImageFilter, ImageDraw
random.seed(5); npr = np.random.default_rng(5)
allj = json.load(open('index/ja.json')); tj = [m for m in allj if m[0].startswith('tj-')]
def photo(im):
    W0, H0 = 600, 840; im = im.convert('RGB').resize((W0, H0), Image.BICUBIC)
    j = lambda k: random.uniform(-k, k)
    P, Q = 60, 70; cv = (W0 + 2 * P, H0 + 2 * Q)
    dst = [(P + j(16), Q + j(16)), (P + W0 + j(16), Q + j(16)), (P + W0 + j(16), Q + H0 + j(16)), (P + j(16), Q + H0 + j(16))]
    src = [(0, 0), (W0, 0), (W0, H0), (0, H0)]
    A = []; B = []
    for (x, y), (u, v) in zip(dst, src): A += [[x, y, 1, 0, 0, 0, -u * x, -u * y], [0, 0, 0, x, y, 1, -v * x, -v * y]]; B += [u, v]
    co = np.linalg.solve(np.array(A), np.array(B))
    bg = Image.new('RGB', cv, tuple(random.randint(30, 190) for _ in range(3)))
    m = Image.new('L', (W0, H0), 255).transform(cv, Image.PERSPECTIVE, co, Image.BILINEAR)
    bg.paste(im.transform(cv, Image.PERSPECTIVE, co, Image.BILINEAR), (0, 0), m)
    g = Image.new('L', cv, 0); d = ImageDraw.Draw(g); x, y = random.randint(0, cv[0]), random.randint(0, cv[1]); r = random.randint(60, 150)
    d.ellipse([x - r, y - r, x + r, y + r], fill=150); g = g.filter(ImageFilter.GaussianBlur(45))
    bg = Image.composite(Image.new('RGB', cv, (255, 255, 255)), bg, g)
    bg = ImageEnhance.Brightness(bg).enhance(random.uniform(.65, 1.2)); bg = ImageEnhance.Color(bg).enhance(random.uniform(.75, 1.15))
    bg = bg.filter(ImageFilter.GaussianBlur(random.uniform(.4, 1.6)))
    # what the site keeps: the guide box, a little wider than the card
    return bg.crop((P - 18, Q - 25, P + W0 + 18, Q + H0 + 25))
fullA = np.concatenate([idx['en'][1], idx['ja'][1]]); artA = np.concatenate([idx['en'][2], idx['ja'][2]])
ids = idx['en'][0] + idx['ja'][0]; nen = len(idx['en'][0]); pos = {i: n for n, i in enumerate(ids)}
has = np.abs(artA).sum(1) > 0; bias = np.r_[np.full(nen, .015), np.zeros(len(ids) - nen)]
info = {m[0]: m for m in allj}
def scan(im, oldwin):
    cr = [(0, 0, 1, 1), (.03, .02, .94, .96)]; win = [tuple(ART), (.08, .14, .84, .40)] + ([(.10, .18, .80, .38)] if oldwin else [])
    qf = proj(feats(sess.run(None, {'pixel_values': np.stack([prep(crop(im, *c)) for c in cr])})[0]), mu, W)
    qa = proj(feats(sess.run(None, {'pixel_values': np.stack([prep(crop(im, *w)) for w in win])})[0]), mua, Wa)
    f = (fullA @ qf.T).max(1); a = (artA @ qa.T).max(1); return np.where(has, (f + a) / 2, f) + bias
def run(label, ms):
    r1 = r4 = n = art1 = 0; bad = []
    for m in ms:
        pid = m[0][3:]; r = requests.get(f'https://tcgplayer-cdn.tcgplayer.com/product/{pid}_in_1000x1000.jpg', timeout=30)
        if r.status_code != 200: continue
        s = scan(photo(Image.open(io.BytesIO(r.content))), True); o = np.argsort(-s)[:8]; n += 1
        rk = [ids[i] for i in o]
        r1 += rk[0] == m[0]; r4 += m[0] in rk[:4]
        art1 += rk[0] != m[0] and rk[0] in info and info[rk[0]][1].split(' - ')[0] == m[1].split(' - ')[0]
        if rk[0] != m[0] and len(bad) < 6: bad.append((m[1], m[2], '->', [(info[x][1:3] if x in info else x, round(float(s[pos[x]]), 2)) for x in rk[:3]]))
    print(f'JA {label}: n={n} first={r1} top4={r4} (wrong first pick was the same Pokemon from another Japanese set: {art1})')
    for b in bad: print('   ', b)
run('hoopa promos', [m for m in tj if m[1].startswith('Hoopa') and 'XY-P' in m[2]])
run('promos', random.sample([m for m in tj if re.search('-P$|/P$|PLAY', m[2])], 60) if (re := __import__('re')) else [])
run('no printed number (1996-2001 etc)', random.sample([m for m in tj if not m[2]], 60))
run('all sets', random.sample(tj, 120))
