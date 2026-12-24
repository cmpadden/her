import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { canvas, powerSwitch, screen } from "./display.js";
import { connectMonitor } from "./monitor.js";
import { furnish } from "./room.js";

const renderer = new T.WebGLRenderer({
  antialias: true,
  preserveDrawingBuffer: true,
});
renderer.shadowMap.enabled = true;
// Only the display texture changes during a call.
renderer.shadowMap.autoUpdate = false;
renderer.shadowMap.needsUpdate = true;
renderer.shadowMap.type = T.PCFShadowMap;
document.body.append(renderer.domElement);
const scene = new T.Scene(),
  camera = new T.PerspectiveCamera(90, 1, 1, 500);
camera.position.y = 32;
const env = new T.PMREMGenerator(renderer);
scene.environment = env.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.22;
let seed = 728;
function rand() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}
function texture(w, h, draw) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  draw(c.getContext("2d"), w, h);
  const t = new T.CanvasTexture(c);
  t.colorSpace = T.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
const mat = (color, roughness = 0.68, metalness = 0, extras = {}) =>
  new T.MeshStandardMaterial({ color, roughness, metalness, ...extras });
const steel = mat(0xd3cbc2, 0.26, 0.87),
  aluminum = mat(0xe6e2dc, 0.39, 0.53),
  ivory = mat(0xfff6de),
  ink = mat(0x292124),
  brass = mat(0xb69a65, 0.3, 0.79);
function add(p, o, x, y, z) {
  p.add(o);
  o.position.set(x, y, z);
  return o;
}
const group = (p, x = 0, y = 0, z = 0) => add(p, new T.Group(), x, y, z);
function mesh(p, geo, m, x, y, z) {
  const o = add(p, new T.Mesh(geo, m), x, y, z);
  o.castShadow = o.receiveShadow = true;
  return o;
}
const box = (p, w, h, d, m, x, y, z, r = 0) =>
  mesh(
    p,
    r ? new RoundedBoxGeometry(w, h, d, 2, r) : new T.BoxGeometry(w, h, d),
    m,
    x,
    y,
    z,
  );
const cyl = (p, r, h, m, x, y, z, b = r) =>
  mesh(p, new T.CylinderGeometry(r, b, h, 48), m, x, y, z);
const ring = (p, r, t, m, x, y, z) => {
  const o = mesh(p, new T.TorusGeometry(r, t, 12, 64), m, x, y, z);
  o.rotation.x = Math.PI / 2;
  return o;
};
function spot(x, y, h = 0, angle = 0.06) {
  // Coordinates in the 1280 x 720 reference, projected onto a horizontal plane.
  const s = (32 - h) / (y - 290),
    g = group(scene, (x - 900) * s, h, -1020 * s);
  g.rotation.y = angle;
  return g;
}
const fade = texture(128, 128, (c) => {
  const g = c.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, "#000e");
  g.addColorStop(0.57, "#0009");
  g.addColorStop(1, "#0000");
  c.fillStyle = g;
  c.fillRect(0, 0, 128, 128);
});
function contact(p, w, d, a = 0.78, y = 0.023) {
  const o = add(
    p,
    new T.Mesh(
      new T.PlaneGeometry(w, d),
      new T.MeshBasicMaterial({
        map: fade,
        transparent: true,
        opacity: a,
        depthWrite: false,
      }),
    ),
    0,
    y,
    0,
  );
  o.rotation.x = -Math.PI / 2;
}
const woodMap = texture(3072, 1536, (c, w, h) => {
  c.fillStyle = "#875941";
  c.fillRect(0, 0, w, h);
  for (let i = 0; i < 19000; i++) {
    const y = rand() * h,
      x = rand() * w - 650,
      l = rand() * 1700;
    c.strokeStyle = rand() < 0.53 ? "#371005" : "#ffca83";
    c.globalAlpha = 0.005 + rand() * 0.038;
    c.lineWidth = rand() ** 5 * 6 + 0.35;
    c.beginPath();
    for (let j = x; j < x + l; j += 30)
      c.lineTo(
        j,
        y +
          Math.sin(j / 270 + y * 0.014) * 6 +
          Math.sin(j / 81 + y * 0.04) * 1.1 +
          rand() * 0.7,
      );
    c.stroke();
  }
  c.globalAlpha = 0.3;
  c.fillStyle = "#2b120a";
  for (let i = 1; i < 7; i++) c.fillRect(0, (i * h) / 7, w, 1);
});
const wood = mat(0xffffff, 0.48, 0, {
  map: woodMap,
  bumpMap: woodMap,
  bumpScale: 0.045,
});
const desk = group(scene, -72, 0, -185);
desk.rotation.y = -1.05;
box(desk, 166, 4.1, 77, wood, 83, -2.06, -38.5, 0.34);
box(desk, 165, 1.2, 76, mat(0x47261c), 83, -4.56, -38.5, 0.23);
box(desk, 164, 6, 74, mat(0x562f22), 83, -7.9, -38.5, 0.35);

// Deep picture-frame computer, in centimetres.
const mac = group(scene, 6, 0, -148);
// The front camera, screen and desk edge share the same horizontal axis.
mac.rotation.y = desk.rotation.y;
const view = new URLSearchParams(location.search).get("view");
const angled = view === "angled";
const room = view === "room";
if (!angled && !room) {
  // Keep the sensor parallel to the display; shift the framing down to include the desk.
  camera.rotation.y = mac.rotation.y;
  camera.position.copy(mac.localToWorld(new T.Vector3(0, 43, 148)));
}
contact(mac, 51, 31);
cyl(mac, 14, 0.84, aluminum, 0, 0.49, -0.8, 14.6).scale.z = 0.73;
cyl(mac, 13, 0.36, steel, 0, 0.18, -0.8).scale.z = 0.72;
box(mac, 8, 12, 3, aluminum, 0, 6, -2, 0.65);
box(mac, 65, 45, 6.4, aluminum, 0, 26, -2.7, 0.42);
box(mac, 64.6, 44.7, 0.18, steel, 0, 26, 0.53, 0.075);
box(mac, 63.9, 44.1, 0.2, ivory, 0, 26, 0.66, 0.09);
for (const i of [-1, 1]) {
  box(mac, 2, 45, 3.7, aluminum, i * 31.5, 26, 2.32, 0.12);
  box(mac, 61.2, 2, 3.7, aluminum, 0, 26 + i * 21.5, 2.32, 0.1);
  box(mac, 2.15, 40.95, 0.25, ivory, i * 29.32, 26, 0.89, 0.1);
}
add(mac, screen, 0, 26, 1.05);
const glow = add(mac, new T.PointLight(0xffefcf, 280, 66, 1.65), 0, 24, 11);

// Foil is a separate surface so the lettering catches light independently of the cloth.
function stampSpine(
  parent,
  w,
  d,
  h,
  { title, spineTitle = title, silver, cover, coverLines },
) {
  const foil = (map) =>
    mat(silver ? 0xdad9d0 : 0xeac176, 0.44, 0.52, {
      alphaMap: map,
      transparent: true,
      depthWrite: false,
    });
  const stamp = texture(1536, 128, (c, width, height) => {
    c.fillStyle = "white";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.font = "bold 80px Georgia, serif";
    c.letterSpacing = "6px";
    c.fillText(
      spineTitle.toUpperCase(),
      width / 2,
      height / 2 + 4,
      width * 0.72,
    );
    for (const x of [85, width - 85]) {
      c.fillRect(x - 10, 0, 5, height);
      c.fillRect(x + 4, 0, 9, height);
    }
  });
  const spine = mesh(
    parent,
    new T.PlaneGeometry(d - 0.5, h - 0.4),
    foil(stamp),
    -w / 2 - 0.1,
    h / 2,
    0,
  );
  spine.rotation.y = -Math.PI / 2;
  spine.castShadow = false;
  if (!cover) return;
  const imprint = texture(640, 512, (c) => {
    c.fillStyle = "white";
    c.textAlign = "center";
    if (coverLines) {
      c.strokeStyle = "white";
      c.lineWidth = 4;
      c.strokeRect(10, 10, 620, 492);
      c.font = "italic 76px Georgia, serif";
      coverLines.forEach((line, i) => c.fillText(line, 320, 153 + i * 95, 560));
      c.fillRect(260, 306, 120, 4);
      c.font = "38px Georgia, serif";
      c.fillText(cover, 320, 398);
      return;
    }
    c.font = "italic 66px Georgia, serif";
    c.fillText(title, 320, 125);
    c.font = "26px Georgia, serif";
    c.fillText(cover, 320, 183);
    for (const [x, y, size] of [
      [320, 348, 48],
      [258, 389, 11],
      [383, 301, 15],
    ]) {
      c.beginPath();
      for (let i = 0; i < 10; i++) {
        const a = (i * Math.PI) / 5,
          r = i % 2 ? size * 0.39 : size;
        c.lineTo(x + r * Math.sin(a), y - r * Math.cos(a));
      }
      c.fill();
    }
  });
  const face = mesh(
    parent,
    new T.PlaneGeometry(w * 0.68, d * 0.8),
    foil(imprint),
    0,
    h + 0.012,
    0,
  );
  face.rotation.x = -Math.PI / 2;
  face.castShadow = false;
}

// Clothbound notebooks with projecting covers, page blocks and rolled spines.
function book(p, w, d, h, color, y, x, z, angle, binding) {
  const b = group(p, x, y, z);
  b.rotation.y = angle;
  const cloth = mat(color);
  for (const a of [0.09, h - 0.09]) box(b, w, 0.18, d, cloth, 0, a, 0, 0.075);
  box(b, w - 0.48, h - 0.32, d - 0.44, mat(0xe0caa0), 0, h / 2, 0, 0.1);
  box(b, 0.58, h, d, cloth, -w / 2 + 0.2, h / 2, 0, 0.23);
  if (binding) stampSpine(b, w, d, h, binding);
  for (let i = 0; i < 6; i++)
    box(
      b,
      w - 0.65,
      0.015,
      0.028,
      mat(0xc9ad86),
      0,
      0.21 + rand() * (h - 0.42),
      d / 2 - 0.22,
    );
  if (binding) b.name = binding.title;
  return b;
}
const folder = group(desk, 34.5, 0, -27);
folder.rotation.y = 1.11;
contact(folder, 50, 42);
book(folder, 32, 21, 1.2, 0x474c42, 0, -3, 0, -0.08);
const books = group(folder, 0, 1.2, 0);
book(books, 26, 19, 1.6, 0x673327, 0, 0, 0, 0.04, { title: "Meditations" });
book(books, 27, 18, 1.55, 0x48716b, 1.6, 0.7, -1, -0.08, {
  title: "The Art of Loving",
  silver: true,
});
book(books, 23, 16, 1.9, 0x986337, 3.15, -1, -2, 0.13, {
  title: "Le Petit Prince",
  cover: "Antoine de Saint-Exupéry",
});
const wallet = spot(752, 516);
contact(wallet, 26, 16);
box(wallet, 15, 0.64, 10, mat(0x493530), 0, 0.36, 0, 0.29);
box(wallet, 14.4, 0.14, 9.5, mat(0x514c40), 0, 0.73, 0, 0.05);
const poetry = spot(838, 540);
contact(poetry, 24, 17);
book(poetry, 13, 7.8, 1.6, 0xa56248, 0, 0, 0, 0, {
  title: "The Prophet",
  spineTitle: "Gibran",
  silver: true,
});
book(poetry, 13, 7.8, 1.6, 0x81252b, 1.6, 0.25, 0, 0.18, {
  title: "Twenty Love Poems and a Song of Despair",
  spineTitle: "Neruda",
});
const rilke = book(poetry, 13, 7.8, 1.6, 0xddd4b6, 3.2, 0.5, 0, -0.21, {
  title: "Letters to a Young Poet",
  spineTitle: "Rilke",
  cover: "Rainer Maria Rilke",
  coverLines: ["Letters to a", "Young Poet"],
});
// A narrow grosgrain bookmark curls down over the page block.
const ribbon = new T.PlaneGeometry(0.52, 1, 1, 16);
const vertices = ribbon.attributes.position;
for (let i = 0; i < vertices.count; i++) {
  const t = 0.5 - vertices.getY(i);
  vertices.setXYZ(i, vertices.getX(i) - 0.45 * t * t, -1.9 * t * t, 2.25 * t);
}
ribbon.computeVertexNormals();
mesh(
  rilke,
  ribbon,
  mat(0x7c1730, 0.54, 0, { side: T.DoubleSide }),
  -3.5,
  0.93,
  3.56,
);

const device = spot(750, 609, 0, 0.14);
contact(device, 17, 11);
const hide = mat(0x804535, 0.54);
box(device, 10.8, 1.12, 6.65, steel, 0, 0.61, 0, 0.32);
box(device, 10.5, 0.31, 6.35, hide, 0, 1.21, 0, 0.15);
box(device, 10.73, 0.24, 6.51, hide, 0, 0.43, 0, 0.11);
cyl(device, 0.88, 0.08, ink, 2.83, 1.4, 0);
ring(device, 0.81, 0.14, aluminum, 2.83, 1.47, 0);
box(device, 2, 0.23, 0.17, steel, 2.72, 0.85, 3.34, 0.07);
for (let i = 0; i < 5; i++)
  box(device, 0.11, 0.22, 0.06, ink, -3.5 + 0.29 * i, 0.85, 3.33, 0.02);

const letter = mat(0xffffff, 0.9, 0, {
  map: texture(768, 540, (c, w, h) => {
    c.fillStyle = "#f4e7cf";
    c.fillRect(0, 0, w, h);
    c.strokeStyle = "#78604d";
    c.lineWidth = 1.5;
    for (let i = 0; i < 12; i++) {
      c.beginPath();
      const end = 130 + rand() * 540;
      for (let x = 68; x < end; x += 4)
        c.lineTo(x, 65 + i * 35 + rand() * 9 - Math.pow(rand(), 6) * 12);
      c.stroke();
    }
  }),
});
function sheet(p, w, d, m, x, y, z, a) {
  const o = box(p, w, 0.068, d, m, x, y, z);
  o.rotation.y = a;
  return o;
}
const red = mat(0x9c2630),
  paper = mat(0xe9d6b8);
const letterLeft = mat(0xffffff, 0.94, 0, {
  map: texture(1152, 768, (c, w, h) => {
    c.fillStyle = "#f3e6c9";
    c.fillRect(0, 0, w, h);
    c.fillStyle = "#574436";
    c.font = 'italic 42px "Snell Roundhand", "Segoe Script", cursive';
    const lines = [
      "My dear,",
      "I passed our little café on the way home.",
      "Someone had left a book on the windowsill,",
      "open to a page of poems. I sat for a while",
      "and read them twice, once for each of us.",
      "I still save you the seat by the window.",
      "With all my love,",
      "T.",
    ];
    lines.forEach((line, i) => {
      c.save();
      c.translate(i > 5 ? 236 : 92 + 6 * Math.sin(i), 105 + 78 * i);
      c.rotate(-0.012 + 0.005 * Math.cos(i));
      c.fillText(line, 0, 0, w - 186);
      c.restore();
    });
  }),
});
const loose = spot(719, 507);
sheet(loose, 21, 14, letterLeft, 0, 0.045, 0, 0.31);
// Lay the loose stationery below the stack, with distinct heights even where
// the rotated corners overlap. Desk-local coordinates keep the edges in frame.
const note = group(desk, 118, 0, -16);
note.rotation.y = 1.07;
contact(note, 32, 19, 0.65, 0.006);
sheet(note, 21, 13, red, 0, 0.05, 0, 0.12);
sheet(note, 20.4, 12.4, letter, 0, 0.14, 0, 0.12);
const envelope = group(desk, 125, 0, -29.5);
envelope.rotation.y = 1.09;
contact(envelope, 31, 22);
sheet(envelope, 21, 12, ivory, 0, 0.23, 0, 0.2);
sheet(envelope, 20, 7, paper, 0, 0.32, -2, 0.2);
const receipt = group(desk, 100.5, 0, -42.5);
receipt.rotation.y = 1.05;
sheet(receipt, 18, 10, letter, 0, 0.06, 0, -0.35);
const mail = group(desk, 110, 0, -25);
mail.rotation.y = 1.28;
contact(mail, 35, 29);
const layerHeight = 0.11,
  stackBase = 0.42,
  layers = 9;
for (let i = 0; i < layers; i++)
  sheet(
    mail,
    20 + rand() * 3,
    12 + rand() * 2,
    [letter, paper, red, ivory][i % 4],
    rand() * 3,
    stackBase + i * layerHeight,
    rand() * 3,
    rand() * 0.53 - 0.21,
  );
const top = stackBase + layers * layerHeight;
sheet(mail, 18, 11, red, -1, top, 1, 0.09);
// A folded note arches above the stack, with both edges resting on it.
const curve = new T.PlaneGeometry(15, 11, 32, 1);
const pos = curve.attributes.position;
for (let i = 0; i < pos.count; i++)
  pos.setZ(i, 2.3 * Math.cos((pos.getX(i) * Math.PI) / 15));
curve.computeVertexNormals();
const fold = group(mail, 0, top + 0.05, 1);
fold.rotation.y = 0.09;
mesh(
  fold,
  curve,
  mat(0xfff6db, 0.87, 0, { side: T.DoubleSide }),
  0,
  0,
  0,
).rotation.x = -Math.PI / 2;

const cup = group(desk, 110.5, 0, -52);
cup.rotation.y = 1.11;
contact(cup, 17, 15);
cyl(cup, 4.6, 9.5, steel, 0, 4.8, 0, 4);
ring(cup, 4.55, 0.14, steel, 0, 9.55, 0);
cyl(cup, 4.41, 0.11, ink, 0, 9.56, 0);
for (let i = 0; i < 11; i++) {
  const a = i * 2.4,
    pen = group(cup, Math.cos(a) * 2.5, 9.6, Math.sin(a) * 2.5);
  pen.rotation.z = -Math.cos(a) * (0.16 + rand() * 0.34);
  pen.rotation.x = Math.sin(a) * 0.29;
  const l = 4 + rand() * 4,
    paint = mat(
      [0x51281d, 0x162530, 0xb11c1a, 0x274660, 0x234136][i % 5],
      0.31,
      0.36,
    );
  cyl(pen, 0.49, l + 2, paint, 0, l / 2 - 1, 0);
  cyl(pen, 0.5, 0.51, i % 2 ? steel : brass, 0, l, 0);
  box(pen, 0.12, 3, 0.19, brass, 0, l - 1.5, 0.53, 0.05);
}
const stand = group(desk, 115.5, 0, -42.5);
stand.rotation.y = 0.69;
contact(stand, 9, 9);
cyl(stand, 1, 1.85, steel, 0, 0.96, 0, 2.3);
ring(stand, 1.83, 0.19, steel, 0, 4, 0).rotation.x = 0;
const postcard = group(stand, 0, 11.8, -0.84);
postcard.rotation.set(-0.1, 0, -0.045);
box(postcard, 10, 14.5, 0.12, paper, 0, 0, 0, 0.055);
const berlin = new T.TextureLoader().load(
  new URL("./berlin.jpg", import.meta.url).href,
  () => renderer.render(scene, camera),
);
berlin.colorSpace = T.SRGBColorSpace;
berlin.anisotropy = 8;
mesh(
  postcard,
  new T.PlaneGeometry(9.9, 14.4),
  mat(0xffffff, 0.94, 0, { map: berlin }),
  0,
  0,
  0.065,
).castShadow = false;

const tray = group(desk, 131, 0, -60.5);
contact(tray, 39, 25);
const walnut = mat(0x522019, 0.35);
box(tray, 31, 0.9, 20, walnut, 0, 0.48, 0, 0.24);
for (const s of [-1, 1]) {
  box(tray, 31, 5, 0.72, walnut, 0, 2.55, 9.65 * s, 0.16);
  box(tray, 0.72, 5, 19, walnut, 15.15 * s, 2.55, 0, 0.16);
}
for (let i = 0; i < 6; i++)
  sheet(
    tray,
    26,
    16,
    i === 5 ? mat(0x567571) : paper,
    0,
    1.2 + i * 0.63,
    0,
    0.03 * i,
  );
function lamp(color, power, x, y, z, target) {
  const light = add(
    scene,
    new T.SpotLight(color, power, 280, 0.84, 0.9, 1.85),
    x,
    y,
    z,
  );
  light.target = add(scene, new T.Object3D(), ...target);
  light.castShadow = true;
  light.shadow.mapSize.set(2048, 2048);
  light.shadow.bias = -0.00015;
  light.shadow.normalBias = 0.025;
  light.shadow.radius = 5;
}
lamp(0xffe6bf, 6200, -23, 78, -141, [-20, 0, -145]);
lamp(0xff9978, 3400, 53, 56, -80, [18, 0, -107]);
add(scene, new T.DirectionalLight(0xadcfff, 0.42), -40, 50, 50);
const space = group(desk, 83, 0, -38.5);
furnish(space, {
  add,
  box,
  cyl,
  group,
  mat,
  ring,
  texture,
  rand,
  wood,
  woodMap,
  brass,
  steel,
  book,
  contact,
});
if (room) {
  camera.position.copy(space.localToWorld(new T.Vector3(127, 56, 165)));
  camera.lookAt(space.localToWorld(new T.Vector3(-24, 16, 6)));
}
// A static grain layer keeps the scene idle between redraws.
const grain = texture(512, 512, (c, w, h) => {
  const pixels = c.createImageData(w, h);
  for (let i = 0; i < pixels.data.length; i += 4) {
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = rand() * 255;
    pixels.data[i + 3] = 255;
  }
  c.putImageData(pixels, 0, 0);
});
const film = document.createElement("div");
film.style.cssText = `position:fixed;inset:0;pointer-events:none;background:url(${grain.image.toDataURL()});opacity:.085;mix-blend-mode:overlay`;
document.body.append(film);
function render() {
  const w = innerWidth,
    h = innerHeight,
    scale = room
      ? Math.min(w / 1390, h / 850)
      : angled
        ? Math.min(w / 1150, h / 710)
        : Math.min(w / 1060, h / 670);
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  renderer.setSize(w, h);
  camera.setViewOffset(
    2040,
    2040,
    1020 - (angled ? 20 : 0) - w / scale / 2,
    1020 + (room ? 0 : angled ? 129 : 200) - h / scale / 2,
    w / scale,
    h / scale,
  );
  renderer.render(scene, camera);
  // Project the hit area and the switch through the same camera in every view.
  function project(x, y) {
    const point = screen
      .localToWorld(
        new T.Vector3(
          (x * screen.geometry.parameters.width) / 2,
          (y * screen.geometry.parameters.height) / 2,
          0,
        ),
      )
      .project(camera);
    return { x: ((point.x + 1) * w) / 2, y: ((1 - point.y) * h) / 2 };
  }
  const corners = [
    project(-1, 1),
    project(1, 1),
    project(1, -1),
    project(-1, -1),
  ];
  const polygon = corners.map(({ x, y }) => `${x}px ${y}px`).join(",");
  document.querySelector("#call").style.clipPath = `polygon(${polygon})`;
  const power = project(
    (2 * powerSwitch.x) / canvas.width - 1,
    1 - (2 * powerSwitch.y) / canvas.height,
  );
  const hint = document.querySelector("#enable-hint");
  hint.style.left = `${power.x}px`;
  hint.style.top = `${power.y}px`;
  hint.classList.toggle("below", power.x < 215);
}
window.addEventListener("resize", render);
render();
connectMonitor(() => renderer.render(scene, camera));
