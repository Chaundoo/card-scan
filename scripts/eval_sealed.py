"""Checks the sealed picture index the way the phone uses it: fake 'phone photos' of random products (tilted, off-centre,
on a busy background, darker or brighter, JPEG) go through the same steps as the site (square on grey, 4 crops,
fingerprint, best match), and it prints how often the right product is 1st / in the top 5 / in the top 12."""
import io, json, random
import numpy as np, onnxruntime as ort, requests
from PIL import Image, ImageEnhance, ImageFilter

MEAN = np.array([0.485, 0.456, 0.406], np.float32); STD = np.array([0.229, 0.224, 0.225], np.float32)
sess = ort.InferenceSession('cache/model_quantized.onnx', providers=['CPUExecutionProvider'])
f = np.fromfile('index/sealed/pca.bin', np.float32); mu, PW = f[:768], f[768:].reshape(768, 128)
vec = np.fromfile('index/sealed/en.bin', np.int8).reshape(-1, 128).astype(np.float32) / 127
meta = json.load(open('index/sealed/en_pic.json'))
names = {it[0]: it[1] for it in json.load(open('index/sealed/en.json'))['items']}
row_pid = np.zeros(len(vec), np.int64)
for m in meta: row_pid[m[1]:m[1] + m[2]] = m[0]
hub = {m[0]: (m[3] if len(m) > 3 else 0) for m in meta}
S = requests.Session()


def pic(pid):
    r = S.get(f'https://tcgplayer-cdn.tcgplayer.com/product/{pid}_in_400x400.jpg', timeout=30)
    return Image.open(io.BytesIO(r.content)).convert('RGB') if r.ok else None


def fake_photo(im, bg, framed=False):
    W, H = 600, 800
    canvas = Image.new('RGB', (W, H), tuple(random.randint(40, 200) for _ in range(3))) if framed else bg.resize((W, H)).filter(ImageFilter.GaussianBlur(6))
    sc = random.uniform(.8, .97 if framed else .9) * min(W / im.width, H / im.height) if framed else random.uniform(.55, .9) * min(W / im.width, H / im.height)
    p = im.resize((max(1, int(im.width * sc)), max(1, int(im.height * sc)))).rotate(random.uniform(-9, 9), expand=True, fillcolor=(90, 90, 90))
    canvas.paste(p, (random.randint(0, max(0, W - p.width)), random.randint(0, max(0, H - p.height))))
    canvas = ImageEnhance.Brightness(canvas).enhance(random.uniform(.7, 1.2))
    b = io.BytesIO(); canvas.save(b, 'JPEG', quality=70); return Image.open(b).convert('RGB')


def square(im):  # same as the site's sSquare
    n = max(im.size); c = Image.new('RGB', (n, n), (128, 128, 128)); c.paste(im, ((n - im.width) // 2, (n - im.height) // 2)); return c


def embed(im, crops):
    W, H = im.size; xs = []
    for x, y, w, h in crops:
        c = im.crop((int(W * x), int(H * y), int(W * (x + w)), int(H * (y + h)))).resize((224, 224), Image.BILINEAR)
        xs.append(((np.asarray(c, np.float32) / 255 - MEAN) / STD).transpose(2, 0, 1))
    h = sess.run(None, {'pixel_values': np.stack(xs)})[0]
    cls = h[:, 0] / np.linalg.norm(h[:, 0], axis=1, keepdims=True); pm = h[:, 1:].mean(1); pm /= np.linalg.norm(pm, axis=1, keepdims=True)
    P = (np.concatenate([cls, pm], 1) - mu) @ PW; return P / np.linalg.norm(P, axis=1, keepdims=True)


q_cache = {}
random.seed(1)
pids = random.sample([m[0] for m in meta], 150)
CROPSETS = {'4 crops': [(0, 0, 1, 1), (.08, .08, .84, .84), (.16, .16, .68, .68), (.25, .2, .5, .6)],
            '8 crops': [(0, 0, 1, 1), (.08, .08, .84, .84), (.16, .16, .68, .68), (.25, .2, .5, .6), (0, 0, .72, .72), (.28, 0, .72, .72), (0, .28, .72, .72), (.28, .28, .72, .72)]}
pics = {}
for pid in pids:
    im = pic(pid)
    if im is not None: pics[pid] = im
keys = list(pics)
for scen in ('busy background', 'framed'):
    random.seed(2); photos = {pid: square(fake_photo(pics[pid], pics[random.choice(keys)], scen == 'framed')) for pid in keys}
    for cname, crops in CROPSETS.items():
        for a in (0, .3):
            rk = []
            for pid, ph in photos.items():
                q = embed(ph, crops) if a == 0 else q_cache[pid]
                if a == 0: q_cache[pid] = q
                sims = (vec @ q.T).max(1); best = {}
                for r, sc in enumerate(sims):
                    p = row_pid[r]
                    if sc > best.get(p, -9): best[p] = sc
                order = sorted(best, key=lambda p: -(best[p] - a * hub[p])); rk.append(order.index(pid) + 1)
            r = np.array(rk)
            print(f'sealed picture eval [{scen}] {cname} hub {a}: {len(r)} photos  top1 {np.mean(r == 1):.0%}  top5 {np.mean(r <= 5):.0%}  top12 {np.mean(r <= 12):.0%}', flush=True)
