import * as T from "three";

// The same canvas drives both the front and angled monitor views.
export const canvas = document.createElement("canvas");
canvas.width = 1440;
canvas.height = 960;
const ctx = canvas.getContext("2d");
const texture = new T.CanvasTexture(canvas);
texture.colorSpace = T.SRGBColorSpace;
texture.anisotropy = 8;
export const screen = new T.Mesh(
  new T.PlaneGeometry(56, 37),
  new T.MeshBasicMaterial({ map: texture, toneMapped: false }),
);
screen.name = "Display";
export const powerSwitch = { x: 75, y: 824 };
// Project a closed spatial curve onto a small light mask. Lighten keeps the
// nearer, brighter edge visible at crossings without stacking translucent caps.
const mask = document.createElement("canvas");
mask.width = 400;
mask.height = 180;
const pen = mask.getContext("2d");
pen.lineCap = "round";
const curve = Array.from({ length: 241 }, (_, i) => {
  const t = (i * Math.PI) / 120;
  return {
    x: -160 * Math.cos(t) - 16 * Math.cos(3 * t),
    y: Math.sin(3 * t),
    z: Math.sin(2 * t),
    ringX: -65 * Math.cos(t),
    ringY: 65 * Math.sin(t),
  };
});

function ribbon(c, angle, fold, speaker, scale) {
  pen.globalCompositeOperation = "source-over";
  pen.fillStyle = "black";
  pen.fillRect(0, 0, mask.width, mask.height);
  pen.globalCompositeOperation = "lighten";
  const cos = Math.cos(angle),
    sin = Math.sin(angle);
  const open = 1 - fold;
  // Keep the thinking circle alive, even while a tool is running for a while.
  const ring = fold * (1 + 0.035 * Math.sin(2 * angle));
  let lastX, lastY;
  for (const p of curve) {
    // Rotate about the horizontal axis, then unwind into a flat circle.
    const depth = p.z * cos - p.y * sin;
    const x = 200 + open * p.x + ring * p.ringX;
    const y = 90 + open * (40 + 10 * speaker) * (p.y * cos + p.z * sin) + ring * p.ringY;
    if (lastX !== undefined) {
      const facing = Math.max(0, Math.min(1, 0.58 + 0.46 * depth));
      const light = Math.min(1, open * (0.32 + 0.68 * facing) + fold * 0.94 + 0.32 * speaker);
      const shade = Math.round(light * 255);
      pen.strokeStyle = `rgb(${shade} ${shade} ${shade})`;
      pen.lineWidth = open * (3.5 + 5 * facing) + fold * 7 + 4.5 * speaker;
      pen.beginPath();
      pen.moveTo(lastX, lastY);
      pen.lineTo(x, y);
      pen.stroke();
    }
    lastX = x;
    lastY = y;
  }
  c.save();
  c.translate(720, 486);
  c.scale(scale, scale);
  c.globalCompositeOperation = "screen";
  c.drawImage(mask, -200, -90);
  // Bloom follows playback only; the microphone cannot light up the ribbon.
  if (speaker > 0.01) {
    c.filter = "blur(7px)";
    c.globalAlpha = speaker * 0.85;
    c.drawImage(mask, -200, -90);
  }
  c.restore();
}

export function paint({
  listening = false,
  angle = 0,
  fold = 0,
  speaker = 0,
  scale = 0.7,
} = {}) {
  const c = ctx;
  c.fillStyle = "#fffef4";
  c.fillRect(0, 0, 1440, 960);
  const g = c.createLinearGradient(110, 110, 1180, 850);
  g.addColorStop(0, "#ef5239");
  g.addColorStop(0.64, "#ff7359");
  g.addColorStop(1, "#fa6050");
  c.fillStyle = g;
  c.fillRect(183, 135, 1074, 703);
  ribbon(c, angle, fold, speaker, scale);
  c.fillStyle = "#f05d35";
  c.fillRect(powerSwitch.x - 24, powerSwitch.y - 34, 48, 68);
  c.fillStyle = "ivory";
  c.fillRect(powerSwitch.x - 17, powerSwitch.y - 24, 34, 46);
  // Recessed indicator just above the orange switch on the left bezel.
  c.save();
  c.beginPath();
  c.arc(71, 746, 8, 0, Math.PI * 2);
  c.lineWidth = 1.5;
  c.strokeStyle = "#a19783";
  c.stroke();
  c.beginPath();
  c.arc(71, 746, 6, 0, Math.PI * 2);
  if (listening) {
    c.shadowColor = "#b42e24a0";
    c.shadowBlur = 8;
    c.fillStyle = "#ad4036";
    c.fill();
  } else {
    c.stroke();
  }
  c.restore();
  const shade = c.createLinearGradient(0, 0, 0, 120);
  shade.addColorStop(0, "#65401d44");
  shade.addColorStop(1, "#764c3300");
  c.fillStyle = shade;
  c.fillRect(0, 0, 1440, 120);
  texture.needsUpdate = true;
}
paint();
