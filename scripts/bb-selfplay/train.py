"""
Train the Bugger Bridge card-play model on self-play data (NumPy only).

    python3 scripts/bb-selfplay/train.py --data data/gen0 [--data data/gen1 ...] \
        --out server/bugger/nn/bb-play-model.json --epochs 8

Model: situation features -> 256 -> 256 -> 14 (chance of taking 0..13 more
tricks). Weights are exported as JSON for server/bugger/nn/model.js.
"""
import argparse, glob, json, os, time
import numpy as np

NUM_FEATURES = 208
NUM_OUTCOMES = 14

# Must match FEATURE_SCALE in server/bugger/nn/features.js
SCALE = np.ones(NUM_FEATURES, dtype=np.float32)
OFF_PLAYER, PER_PLAYER, OFF_GAME = 165, 7, 205
for r in range(4):
    o = OFF_PLAYER + r * PER_PLAYER
    for k in (0, 1, 2, 5):
        SCALE[o + k] = 13
SCALE[OFF_GAME + 1] = 13
SCALE[OFF_GAME + 2] = 13


def load(dirs):
    Xs, ys = [], []
    for d in dirs:
        for xf in sorted(glob.glob(os.path.join(d, "X_*.i8"))):
            yf = xf.replace("X_", "y_").replace(".i8", ".u8")
            X = np.fromfile(xf, dtype=np.int8).reshape(-1, NUM_FEATURES)
            y = np.fromfile(yf, dtype=np.uint8)
            assert len(X) == len(y), xf
            Xs.append(X); ys.append(y)
    return np.concatenate(Xs), np.concatenate(ys).astype(np.int64)


class Adam:
    def __init__(self, params, lr):
        self.p, self.lr, self.t = params, lr, 0
        self.m = [np.zeros_like(x) for x in params]
        self.v = [np.zeros_like(x) for x in params]

    def step(self, grads, wd=0.0):
        self.t += 1
        b1, b2, eps = 0.9, 0.999, 1e-8
        for i, (p, g) in enumerate(zip(self.p, grads)):
            if wd and p.ndim == 2:
                g = g + wd * p
            self.m[i] = b1 * self.m[i] + (1 - b1) * g
            self.v[i] = b2 * self.v[i] + (1 - b2) * g * g
            mh = self.m[i] / (1 - b1 ** self.t)
            vh = self.v[i] / (1 - b2 ** self.t)
            p -= self.lr * mh / (np.sqrt(vh) + eps)


def forward(params, x):
    W1, b1, W2, b2, W3, b3 = params
    h1 = np.maximum(x @ W1 + b1, 0)
    h2 = np.maximum(h1 @ W2 + b2, 0)
    z = h2 @ W3 + b3
    return h1, h2, z


def softmax(z):
    z = z - z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=1, keepdims=True)


def evaluate(params, X, y, bs=8192):
    ce, mae, n = 0.0, 0.0, 0
    ks = np.arange(NUM_OUTCOMES, dtype=np.float32)
    for i in range(0, len(X), bs):
        x = X[i:i + bs].astype(np.float32) / SCALE
        _, _, z = forward(params, x)
        p = softmax(z)
        t = y[i:i + bs]
        ce -= np.log(p[np.arange(len(t)), t] + 1e-9).sum()
        mae += np.abs(p @ ks - t).sum()
        n += len(t)
    return ce / n, mae / n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", action="append", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--epochs", type=int, default=8)
    ap.add_argument("--hidden", type=int, default=256)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--batch", type=int, default=1024)
    ap.add_argument("--init", help="start from an existing model JSON")
    ap.add_argument("--version", default="v1")
    args = ap.parse_args()

    rng = np.random.default_rng(0)
    X, y = load(args.data)
    perm = rng.permutation(len(X))
    X, y = X[perm], y[perm]
    nval = min(100_000, len(X) // 20)
    Xv, yv, Xt, yt = X[:nval], y[:nval], X[nval:], y[nval:]
    print(f"{len(Xt):,} training / {nval:,} validation examples")

    H = args.hidden
    def he(i, o):
        return (rng.standard_normal((i, o)) * np.sqrt(2.0 / i)).astype(np.float32)
    params = [he(NUM_FEATURES, H), np.zeros(H, np.float32), he(H, H), np.zeros(H, np.float32),
              he(H, NUM_OUTCOMES) * 0.1, np.zeros(NUM_OUTCOMES, np.float32)]
    if args.init:
        m = json.load(open(args.init))
        for li, l in enumerate(m["layers"]):
            params[2 * li] = np.array(l["W"], np.float32).reshape(l["out"], l["in"]).T.copy()
            params[2 * li + 1] = np.array(l["b"], np.float32)

    opt = Adam(params, args.lr)
    print("start: val loss %.4f, tricks error %.3f" % evaluate(params, Xv, yv))
    B = args.batch
    for ep in range(args.epochs):
        t0 = time.time()
        opt.lr = args.lr * (0.5 ** max(0, ep - args.epochs // 2))
        order = rng.permutation(len(Xt))
        for i in range(0, len(order) - B + 1, B):
            idx = order[i:i + B]
            x = Xt[idx].astype(np.float32) / SCALE
            t = yt[idx]
            W1, b1, W2, b2, W3, b3 = params
            h1, h2, z = forward(params, x)
            p = softmax(z)
            p[np.arange(B), t] -= 1
            dz = p / B
            dW3 = h2.T @ dz; db3 = dz.sum(0)
            dh2 = (dz @ W3.T) * (h2 > 0)
            dW2 = h1.T @ dh2; db2 = dh2.sum(0)
            dh1 = (dh2 @ W2.T) * (h1 > 0)
            dW1 = x.T @ dh1; db1 = dh1.sum(0)
            opt.step([dW1, db1, dW2, db2, dW3, db3], wd=1e-5)
        vl, vm = evaluate(params, Xv, yv)
        print(f"epoch {ep + 1}: val loss {vl:.4f}, tricks error {vm:.3f}  ({time.time() - t0:.0f}s, lr {opt.lr:.1e})")

    layers = []
    for li in range(3):
        W, b = params[2 * li], params[2 * li + 1]
        layers.append({"in": int(W.shape[0]), "out": int(W.shape[1]),
                       "W": [round(float(v), 5) for v in W.T.reshape(-1)],
                       "b": [round(float(v), 5) for v in b]})
    with open(args.out, "w") as f:
        json.dump({"version": args.version, "features": NUM_FEATURES, "outcomes": NUM_OUTCOMES,
                   "trained_on": len(Xt), "layers": layers}, f, separators=(",", ":"))
    print("saved", args.out, f"{os.path.getsize(args.out) / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
