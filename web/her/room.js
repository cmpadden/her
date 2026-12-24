import * as T from "three";

// The skyline stays out of focus; bake the distant lights once, behind the glass.
function skyline(texture, rand) {
  return texture(2048, 1024, (c, w, h) => {
    const sky = c.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, "#061529");
    sky.addColorStop(0.57, "#255063");
    sky.addColorStop(1, "#593d32");
    c.fillStyle = sky;
    c.fillRect(0, 0, w, h);
    const lights = ["#ffe4ab", "#e3f6ce", "#abeeff", "#ffc588", "#fff6dd"];
    const dots = [];
    for (let layer = 0; layer < 3; layer++) {
      for (let x = -20; x < w;) {
        const width = 56 + rand() * 185,
          top = 160 + layer * 158 + rand() * 335;
        c.fillStyle = ["#1d3b4c", "#142c38", "#0b1f29"][layer];
        c.fillRect(x, top, width, h - top);
        c.fillStyle = "#04132180";
        c.fillRect(x, top, width * 0.24, h - top);
        const step = 8 + layer * 5,
          tint = lights[Math.floor(rand() * lights.length)];
        for (let y = top + 10; y < h; y += step) {
          const occupied = rand();
          for (let i = x + 6; i < x + width - 6; i += step) {
            if (rand() > occupied * 0.62) continue;
            c.fillStyle =
              rand() < 0.55 ? tint : lights[Math.floor(rand() * lights.length)];
            c.globalAlpha = 0.18 + rand() ** 2 * 0.82;
            c.fillRect(i, y, step * 0.62, step * 0.38);
          }
        }
        c.globalAlpha = 1;
        if (rand() < 0.6) {
          c.fillStyle = rand() < 0.5 ? "#45c8ed" : "#ef6965";
          c.fillRect(x + 6, top + 2, width * 0.3, 5);
        }
        dots.push([x + width * 0.6, top - 3, "#ff495d"]);
        x += width + rand() * 28;
      }
    }
    const copy = document.createElement("canvas");
    copy.width = w;
    copy.height = h;
    copy.getContext("2d").drawImage(c.canvas, 0, 0);
    c.filter = "blur(3px)";
    c.drawImage(copy, 0, 0);
    c.filter = "none";
    c.globalCompositeOperation = "screen";
    for (let i = 0; i < 250; i++)
      dots.push([
        rand() * w,
        300 + rand() * 630,
        rand() < 0.15 ? "#ec5052" : lights[i % 5],
      ]);
    for (const [x, y, color] of dots) {
      const radius = 2 + rand() ** 2 * 7;
      c.shadowBlur = radius * 1.6;
      c.shadowColor = color;
      c.fillStyle = color;
      c.globalAlpha = 0.15 + rand() * 0.72;
      c.beginPath();
      c.arc(x, y, radius, 0, Math.PI * 2);
      c.fill();
    }
  });
}

export function furnish(
  space,
  {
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
  },
) {
  // Centimetres relative to the middle of the desk, with +z toward the seat.
  const black = mat(0x202229, 0.38, 0.65),
    trim = mat(0x492619, 0.52),
    frame = mat(0x695541, 0.42, 0.48);
  const panels = woodMap.clone();
  panels.center.set(0.5, 0.5);
  panels.rotation = Math.PI / 2;
  const veneer = mat(0xa37563, 0.62, 0, { map: panels });
  const city = new T.MeshBasicMaterial({
    map: skyline(texture, rand),
    side: T.DoubleSide,
  });
  const view = add(
    space,
    new T.Mesh(new T.PlaneGeometry(760, 380), city),
    -202,
    29,
    26,
  );
  view.rotation.y = Math.PI / 2;
  const floor = mat(0x705240, 0.52, 0, { map: woodMap });
  box(space, 540, 3, 520, floor, 163, -76, 186);
  contact(group(space, 0, -74.49, -5), 240, 172, 0.83);
  add(space, new T.HemisphereLight(0xffeadb, 0x633129, 0.34), 0, 120, 0);
  // Window and low sill, with cool spill along the left edge of the desk.
  box(space, 9, 62, 490, trim, -102, -45, 165);
  box(space, 16, 4, 490, wood, -102, -14, 165, 0.35);
  for (let i = 0; i < 6; i++) {
    const z = -55 + i * 86;
    box(space, 8, 238, 4, frame, -102, 103, z, 0.3);
    box(space, 1.2, 238, 1.5, black, -97.8, 103, z, 0.12);
  }
  for (const y of [3, 117]) box(space, 4, 2, 460, frame, -102, y, 167, 0.18);
  add(space, new T.PointLight(0x92d8ff, 3600, 235), -89, 36, 52);
  for (let i = 0; i < 12; i++) {
    box(space, 33.8, 300, 4, veneer, -85 + 34 * i, 73, -54, 0.18);
  }
  box(space, 420, 11, 3, trim, 104, -69, -51);
  // A deep timber surround above the writing alcove.
  box(space, 195, 5, 33, wood, -2, 87, -36, 0.32);
  // Set the brass lip proud of the shelf face at z = -19.5.
  box(space, 194.8, 1.6, 0.5, brass, -2, 85.1, -19.3, 0.12);
  for (let i = 0; i < 5; i++)
    box(space, 38.3, 87, 28, veneer, -79 + i * 39, 133, -37, 0.25);
  for (const x of [94, 169, 244]) box(space, 4, 280, 42, trim, x, 65, -33, 0.2);
  for (const y of [-30, 6, 44, 84, 125])
    box(space, 150, 3, 40, wood, 169, y, -33, 0.15);
  const covers = [0x612720, 0x33484a, 0xc7aa77, 0x32252b, 0x9b523b, 0x7a7156];
  for (const y of [7.5, 45.5, 85.5]) {
    for (let x = 97; x < 154;) {
      const w = 2 + rand() * 4,
        h = 18 + rand() * 12;
      const m = mat(covers[Math.floor(rand() * covers.length)]);
      box(space, w, h, 18, m, x + w / 2, y + h / 2, -26, 0.24);
      box(space, w * 0.74, 0.3, 0.15, brass, x + w / 2, y + h * 0.77, -16.96);
      x += w + 0.19;
    }
  }
  for (let i = 0; i < 3; i++)
    book(
      group(space, 193, 7.5, -27),
      32,
      21,
      3,
      covers[i],
      i * 3,
      0,
      0,
      rand() * 0.25,
    );
  // Tapered legs and a bank of drawers.
  for (const x of [-76, 76])
    for (const z of [-31, 31]) box(space, 5, 66, 5, trim, x, -41, z, 0.4);
  box(space, 40, 54, 64, trim, 60, -37, 0, 0.6);
  for (let i = 0; i < 3; i++) {
    box(space, 38.8, 16.9, 2, wood, 60, -19 - i * 17.6, 33, 0.35);
    box(space, 11, 1.1, 2, brass, 60, -17 - i * 17.6, 35, 0.35);
  }
  // Pivoting black reading lamp.
  const task = group(space, -70, 0, -23);
  contact(task, 30, 30);
  cyl(task, 9, 1.4, black, 0, 0.75, 0, 10);
  cyl(task, 1, 49, black, 0, 25, 0);
  const arm = group(task, 0, 49, 0);
  arm.rotation.z = -0.96;
  for (const z of [-1.3, 1.3]) box(arm, 1, 32, 0.75, black, 0, 16, z, 0.15);
  cyl(task, 2.4, 5, brass, 0, 49, 0).rotation.x = Math.PI / 2;
  const shade = group(task, 26, 65, 0);
  shade.rotation.z = 0.18;
  cyl(shade, 3, 5, black, 0, 1, 0);
  cyl(shade, 4, 8, black, 0, -5, 0, 10);
  cyl(
    shade,
    9.6,
    0.24,
    new T.MeshBasicMaterial({ color: 0xfff6ce }),
    0,
    -9.1,
    0,
  );
  add(shade, new T.PointLight(0xffe3b1, 940, 115), 0, -11, 0);
  // Pleated silk lamp and its pool of rose light on the paneling.
  const lamp = group(space, 60, 0, -35);
  // The offset chrome stem emerges from behind the tray, then bends back
  // toward the socket. Keep the low foot inside the rear edge of the desk.
  box(lamp, 19, 0.75, 5.6, steel, -7, 0.39, 0, 0.35);
  const stem = new T.CurvePath();
  const v = (x, y) => new T.Vector3(x, y, 0);
  stem.add(new T.LineCurve3(v(-12, 0.7), v(-12, 27)));
  stem.add(new T.QuadraticBezierCurve3(v(-12, 27), v(-12, 32), v(-7, 32)));
  stem.add(new T.LineCurve3(v(-7, 32), v(-4, 32)));
  stem.add(new T.QuadraticBezierCurve3(v(-4, 32), v(0, 32), v(0, 36)));
  stem.add(new T.LineCurve3(v(0, 36), v(0, 52)));
  add(lamp, new T.Mesh(new T.TubeGeometry(stem, 96, 0.58, 16), steel), 0, 0, 0);
  cyl(lamp, 1.1, 1.3, steel, -12, 1.2, 0);
  const silk = texture(512, 128, (c, w, h) => {
    const g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, "#c73350");
    g.addColorStop(0.65, "#ff778b");
    g.addColorStop(1, "#fa5269");
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);
    c.fillStyle = "#740b292e";
    for (let i = 0; i < w; i += 8) c.fillRect(i, 0, 2, h);
  });
  const fabric = new T.MeshBasicMaterial({ map: silk, side: T.DoubleSide });
  add(
    lamp,
    new T.Mesh(new T.CylinderGeometry(14, 16, 24, 64, 1, true), fabric),
    0,
    54,
    0,
  );
  cyl(
    lamp,
    14.1,
    0.08,
    new T.MeshBasicMaterial({ color: 0xffcfab }),
    0,
    64.5,
    0,
  );
  ring(lamp, 14, 0.25, brass, 0, 66, 0);
  ring(lamp, 16, 0.25, brass, 0, 42, 0);
  add(lamp, new T.PointLight(0xff3955, 4200, 140), 0, 53, -3);
  add(lamp, new T.PointLight(0xffad70, 1400, 95), 0, 40, 0);
}
