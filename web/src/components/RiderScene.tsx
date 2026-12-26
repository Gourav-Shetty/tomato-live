import { Suspense, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { ContactShadows, Float, RoundedBox } from "@react-three/drei";
import { useReducedMotion } from "motion/react";
import * as THREE from "three";

/**
 * A hand-built low-poly delivery rider on a scooter, drawn entirely from
 * Three.js primitives (no downloaded model, no external textures). The road
 * dashes scroll, the wheels spin, the rider bobs and the camera leans with the
 * pointer. Under prefers-reduced-motion everything holds still.
 */

type Variant = "hero" | "compact";

function makeChipTexture(title: string, value: string, accent: string): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 200;
  const ctx = canvas.getContext("2d")!;
  const r = 36;
  ctx.beginPath();
  ctx.roundRect(6, 6, 628, 188, r);
  ctx.fillStyle = "#FFFDF8";
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = "#E2D7C6";
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(62, 100, 16, 0, Math.PI * 2);
  ctx.fillStyle = accent;
  ctx.fill();
  ctx.fillStyle = "#6F6558";
  ctx.font = "600 26px 'JetBrains Mono Variable', monospace";
  ctx.fillText(title.toUpperCase(), 100, 76);
  ctx.fillStyle = "#17130F";
  ctx.font = "700 52px 'Manrope Variable', sans-serif";
  ctx.fillText(value, 100, 140);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function Limb({
  from,
  to,
  radius,
  color,
}: {
  from: [number, number, number];
  to: [number, number, number];
  radius: number;
  color: string;
}) {
  const { mid, quat, length } = useMemo(() => {
    const a = new THREE.Vector3(...from);
    const b = new THREE.Vector3(...to);
    const dir = b.clone().sub(a);
    const len = dir.length();
    const midpoint = a.clone().add(b).multiplyScalar(0.5);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    return { mid: midpoint, quat: q, length: len };
  }, [from, to]);

  return (
    <mesh position={mid} quaternion={quat}>
      <capsuleGeometry args={[radius, Math.max(0.02, length - radius * 2), 6, 12]} />
      <meshStandardMaterial color={color} roughness={0.62} />
    </mesh>
  );
}

function Wheel({ position, spinRef }: { position: [number, number, number]; spinRef: React.RefObject<THREE.Group | null> }) {
  return (
    <group position={position} rotation={[Math.PI / 2, 0, 0]}>
      <group ref={spinRef}>
        <mesh>
          <cylinderGeometry args={[0.36, 0.36, 0.18, 28]} />
          <meshStandardMaterial color="#17130F" roughness={0.85} />
        </mesh>
        <mesh position={[0, 0.1, 0]}>
          <cylinderGeometry args={[0.17, 0.17, 0.02, 20]} />
          <meshStandardMaterial color="#F6F1E7" roughness={0.5} />
        </mesh>
        <mesh position={[0, 0.1, 0]}>
          <boxGeometry args={[0.52, 0.02, 0.07]} />
          <meshStandardMaterial color="#F6F1E7" roughness={0.5} />
        </mesh>
        <mesh position={[0, 0.1, 0]} rotation={[0, Math.PI / 2, 0]}>
          <boxGeometry args={[0.52, 0.02, 0.07]} />
          <meshStandardMaterial color="#F6F1E7" roughness={0.5} />
        </mesh>
      </group>
    </group>
  );
}

function ScooterAndRider({ reduce, compact }: { reduce: boolean; compact: boolean }) {
  const rig = useRef<THREE.Group>(null);
  const frontWheel = useRef<THREE.Group>(null);
  const rearWheel = useRef<THREE.Group>(null);
  const rider = useRef<THREE.Group>(null);
  const headlight = useRef<THREE.Mesh>(null);

  useFrame(({ clock }) => {
    if (reduce) return;
    const t = clock.elapsedTime;
    if (rig.current) {
      rig.current.position.y = Math.sin(t * 5.2) * 0.014;
      rig.current.rotation.z = Math.sin(t * 2.6) * 0.008;
      rig.current.rotation.y = Math.sin(t * 0.55) * 0.045;
    }
    if (frontWheel.current) frontWheel.current.rotation.y = t * 8.5;
    if (rearWheel.current) rearWheel.current.rotation.y = t * 8.5;
    if (rider.current) {
      rider.current.position.y = Math.sin(t * 5.2 + 0.5) * 0.012;
      rider.current.rotation.z = Math.sin(t * 2.6 + 0.4) * 0.012;
    }
    if (headlight.current) {
      const material = headlight.current.material as THREE.MeshStandardMaterial;
      material.emissiveIntensity = 1.1 + Math.sin(t * 3) * 0.15;
    }
  });

  return (
    <group ref={rig} position={[0.15, 0, 0]} scale={compact ? 0.92 : 1}>
      {/* Wheels */}
      <Wheel position={[0.98, 0.36, 0]} spinRef={frontWheel} />
      <Wheel position={[-0.86, 0.36, 0]} spinRef={rearWheel} />

      {/* Chassis */}
      <RoundedBox args={[1.95, 0.42, 0.62]} radius={0.18} smoothness={4} position={[0.02, 0.64, 0]}>
        <meshStandardMaterial color="#E63B2E" roughness={0.42} metalness={0.06} />
      </RoundedBox>
      <RoundedBox args={[0.92, 0.12, 0.56]} radius={0.05} smoothness={4} position={[0.26, 0.44, 0]}>
        <meshStandardMaterial color="#B42318" roughness={0.55} />
      </RoundedBox>
      <RoundedBox args={[0.36, 0.98, 0.66]} radius={0.15} smoothness={4} position={[0.86, 0.98, 0]} rotation={[0, 0, -0.2]}>
        <meshStandardMaterial color="#E63B2E" roughness={0.42} metalness={0.06} />
      </RoundedBox>
      <RoundedBox args={[0.62, 0.52, 0.62]} radius={0.16} smoothness={4} position={[-0.8, 0.68, 0]}>
        <meshStandardMaterial color="#D9342A" roughness={0.45} />
      </RoundedBox>
      <RoundedBox args={[0.98, 0.2, 0.5]} radius={0.1} smoothness={4} position={[-0.42, 0.92, 0]}>
        <meshStandardMaterial color="#17130F" roughness={0.7} />
      </RoundedBox>

      {/* Front fender */}
      <RoundedBox args={[0.62, 0.12, 0.26]} radius={0.06} smoothness={4} position={[0.98, 0.78, 0]} rotation={[0, 0, -0.12]}>
        <meshStandardMaterial color="#B42318" roughness={0.5} />
      </RoundedBox>

      {/* Stem + handlebar */}
      <mesh position={[0.9, 1.3, 0]} rotation={[0, 0, -0.2]}>
        <cylinderGeometry args={[0.045, 0.05, 0.5, 12]} />
        <meshStandardMaterial color="#17130F" roughness={0.6} />
      </mesh>
      <mesh position={[0.86, 1.46, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[0.045, 0.045, 0.92, 12]} />
        <meshStandardMaterial color="#17130F" roughness={0.6} />
      </mesh>
      <mesh position={[0.86, 1.46, 0.44]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[0.062, 0.062, 0.16, 12]} />
        <meshStandardMaterial color="#2A231D" roughness={0.8} />
      </mesh>
      <mesh position={[0.86, 1.46, -0.44]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[0.062, 0.062, 0.16, 12]} />
        <meshStandardMaterial color="#2A231D" roughness={0.8} />
      </mesh>

      {/* Headlight */}
      <mesh ref={headlight} position={[1.06, 1.14, 0]} rotation={[0, 0, Math.PI / 2]}>
        <cylinderGeometry args={[0.15, 0.17, 0.12, 24]} />
        <meshStandardMaterial color="#FFF3D6" emissive="#FFD9A0" emissiveIntensity={1.2} roughness={0.25} />
      </mesh>
      <pointLight position={[1.5, 1.2, 0.6]} intensity={4} distance={4.5} color="#FFD9A0" />

      {/* Delivery box */}
      <group position={[-1.08, 1.34, 0]}>
        <RoundedBox args={[0.74, 0.74, 0.74]} radius={0.1} smoothness={4}>
          <meshStandardMaterial color="#F6F1E7" roughness={0.55} />
        </RoundedBox>
        <RoundedBox args={[0.77, 0.16, 0.77]} radius={0.05} smoothness={4} position={[0, 0.2, 0]}>
          <meshStandardMaterial color="#E63B2E" roughness={0.45} />
        </RoundedBox>
        <mesh position={[0, -0.06, 0.375]} rotation={[Math.PI / 2, 0, 0]}>
          <cylinderGeometry args={[0.15, 0.15, 0.02, 24]} />
          <meshStandardMaterial color="#E63B2E" roughness={0.45} />
        </mesh>
        <mesh position={[0.02, 0.06, 0.39]} rotation={[0, 0, 0.5]}>
          <boxGeometry args={[0.14, 0.05, 0.02]} />
          <meshStandardMaterial color="#2F6B4F" roughness={0.5} />
        </mesh>
      </group>

      {/* Rider */}
      <group ref={rider}>
        {/* Torso */}
        <RoundedBox args={[0.52, 0.82, 0.44]} radius={0.2} smoothness={4} position={[-0.14, 1.56, 0]} rotation={[0, 0, 0.16]}>
          <meshStandardMaterial color="#E63B2E" roughness={0.55} />
        </RoundedBox>
        <RoundedBox args={[0.54, 0.13, 0.46]} radius={0.05} smoothness={4} position={[-0.09, 1.64, 0]} rotation={[0, 0, 0.16]}>
          <meshStandardMaterial color="#F6F1E7" roughness={0.55} />
        </RoundedBox>

        {/* Head + helmet */}
        <mesh position={[0.06, 2.12, 0]}>
          <sphereGeometry args={[0.23, 24, 24]} />
          <meshStandardMaterial color="#C98B63" roughness={0.65} />
        </mesh>
        <mesh position={[0.04, 2.19, 0]} scale={[1.06, 0.9, 1.06]}>
          <sphereGeometry args={[0.27, 28, 28]} />
          <meshStandardMaterial color="#17130F" roughness={0.42} metalness={0.08} />
        </mesh>
        <mesh position={[0.04, 2.2, 0]} rotation={[0, 0, Math.PI / 2]}>
          <torusGeometry args={[0.268, 0.022, 10, 32, Math.PI]} />
          <meshStandardMaterial color="#F6F1E7" roughness={0.5} />
        </mesh>
        <mesh position={[0.29, 2.1, 0]} rotation={[0, 0, Math.PI / 2]}>
          <cylinderGeometry args={[0.1, 0.1, 0.05, 20]} />
          <meshStandardMaterial color="#2A231D" roughness={0.25} metalness={0.3} />
        </mesh>

        {/* Arms to handlebar */}
        <Limb from={[0.02, 1.84, 0.25]} to={[0.84, 1.48, 0.4]} radius={0.085} color="#E63B2E" />
        <Limb from={[0.02, 1.84, -0.25]} to={[0.84, 1.48, -0.4]} radius={0.085} color="#E63B2E" />
        <mesh position={[0.86, 1.47, 0.42]}>
          <sphereGeometry args={[0.085, 16, 16]} />
          <meshStandardMaterial color="#C98B63" roughness={0.65} />
        </mesh>
        <mesh position={[0.86, 1.47, -0.42]}>
          <sphereGeometry args={[0.085, 16, 16]} />
          <meshStandardMaterial color="#C98B63" roughness={0.65} />
        </mesh>

        {/* Legs */}
        <Limb from={[-0.22, 1.08, 0.2]} to={[0.2, 0.84, 0.27]} radius={0.11} color="#17130F" />
        <Limb from={[0.2, 0.84, 0.27]} to={[0.34, 0.52, 0.27]} radius={0.095} color="#17130F" />
        <Limb from={[-0.22, 1.08, -0.2]} to={[0.2, 0.84, -0.27]} radius={0.11} color="#17130F" />
        <Limb from={[0.2, 0.84, -0.27]} to={[0.34, 0.52, -0.27]} radius={0.095} color="#17130F" />
        <RoundedBox args={[0.3, 0.13, 0.18]} radius={0.06} smoothness={4} position={[0.42, 0.48, 0.27]}>
          <meshStandardMaterial color="#F6F1E7" roughness={0.6} />
        </RoundedBox>
        <RoundedBox args={[0.3, 0.13, 0.18]} radius={0.06} smoothness={4} position={[0.42, 0.48, -0.27]}>
          <meshStandardMaterial color="#F6F1E7" roughness={0.6} />
        </RoundedBox>
      </group>
    </group>
  );
}

function Road({ reduce }: { reduce: boolean }) {
  const dashes = useRef<Array<THREE.Mesh | null>>([]);
  const count = 14;
  const span = 28;
  const bases = useMemo(() => Array.from({ length: count }, (_, i) => -span / 2 + i * (span / count)), []);

  useFrame(({ clock }) => {
    if (reduce) return;
    const shift = (clock.elapsedTime * 5.2) % (span / count);
    for (let i = 0; i < count; i += 1) {
      const mesh = dashes.current[i];
      if (!mesh) continue;
      const raw = bases[i] - shift + span / 2;
      mesh.position.x = ((raw % span) + span) % span - span / 2;
    }
  });

  return (
    <group>
      <RoundedBox args={[span + 4, 0.12, 3.5]} radius={0.05} smoothness={3} position={[0, -0.08, 0]}>
        <meshStandardMaterial color="#221C17" roughness={0.92} />
      </RoundedBox>
      <mesh position={[0, 0.0, 1.62]}>
        <boxGeometry args={[span + 4, 0.02, 0.06]} />
        <meshStandardMaterial color="#F6F1E7" roughness={0.7} transparent opacity={0.35} />
      </mesh>
      <mesh position={[0, 0.0, -1.62]}>
        <boxGeometry args={[span + 4, 0.02, 0.06]} />
        <meshStandardMaterial color="#F6F1E7" roughness={0.7} transparent opacity={0.35} />
      </mesh>
      {bases.map((x, index) => (
        <mesh
          key={index}
          ref={(el) => {
            dashes.current[index] = el;
          }}
          position={[x, 0.0, 0]}
        >
          <boxGeometry args={[0.95, 0.02, 0.11]} />
          <meshStandardMaterial color="#F6F1E7" roughness={0.6} transparent opacity={0.8} />
        </mesh>
      ))}
    </group>
  );
}

function HexTile({ position, color, delay, reduce }: { position: [number, number, number]; color: string; delay: number; reduce: boolean }) {
  const mesh = useRef<THREE.Group>(null);
  useFrame(({ clock }) => {
    if (reduce || !mesh.current) return;
    mesh.current.rotation.z = clock.elapsedTime * 0.18 + delay;
  });
  return (
    <Float speed={reduce ? 0 : 1.3} rotationIntensity={reduce ? 0 : 0.35} floatIntensity={reduce ? 0 : 0.55} floatingRange={[-0.12, 0.16]}>
      <group position={position} rotation={[Math.PI / 2, 0, 0]}>
        <group ref={mesh}>
          <mesh>
            <cylinderGeometry args={[0.44, 0.44, 0.12, 6]} />
            <meshStandardMaterial color={color} roughness={0.42} metalness={0.05} />
          </mesh>
          <mesh position={[0, 0.07, 0]}>
            <cylinderGeometry args={[0.25, 0.25, 0.02, 6]} />
            <meshStandardMaterial color="#FFFDF8" roughness={0.5} transparent opacity={0.85} />
          </mesh>
        </group>
      </group>
    </Float>
  );
}

function OrderChip({
  position,
  rotation,
  title,
  value,
  accent,
  reduce,
}: {
  position: [number, number, number];
  rotation: [number, number, number];
  title: string;
  value: string;
  accent: string;
  reduce: boolean;
}) {
  const texture = useMemo(() => makeChipTexture(title, value, accent), [title, value, accent]);
  return (
    <Float speed={reduce ? 0 : 1.1} rotationIntensity={reduce ? 0 : 0.12} floatIntensity={reduce ? 0 : 0.3} floatingRange={[-0.08, 0.1]}>
      <mesh position={position} rotation={rotation}>
        <planeGeometry args={[1.38, 0.431]} />
        <meshBasicMaterial map={texture} transparent toneMapped={false} />
      </mesh>
    </Float>
  );
}

function CameraRig({ reduce, compact }: { reduce: boolean; compact: boolean }) {
  const { camera, pointer } = useThree();
  const target = useMemo(() => new THREE.Vector3(0, compact ? 1.15 : 1.2, 0), [compact]);
  useFrame(() => {
    if (reduce) {
      camera.lookAt(target);
      return;
    }
    const baseX = 0;
    const baseY = compact ? 2.0 : 2.15;
    const baseZ = compact ? 7.6 : 8.8;
    camera.position.x += (baseX + pointer.x * 0.42 - camera.position.x) * 0.04;
    camera.position.y += (baseY + pointer.y * 0.18 - camera.position.y) * 0.04;
    camera.position.z += (baseZ - camera.position.z) * 0.04;
    camera.lookAt(target);
  });
  return null;
}

function Scene({ reduce, compact }: { reduce: boolean; compact: boolean }) {
  const chips = useMemo(
    () => [
      { position: [-1.32, 2.55, 0.5] as [number, number, number], rotation: [0, 0.26, 0.03] as [number, number, number], title: "Rider assigned", value: "Arjun · 0.8 km away", accent: "#E63B2E" },
      { position: [1.32, 2.72, -0.3] as [number, number, number], rotation: [0, -0.24, -0.02] as [number, number, number], title: "Live ETA", value: "12 min", accent: "#2F6B4F" },
      { position: [1.34, 1.22, 0.8] as [number, number, number], rotation: [0, -0.26, 0.02] as [number, number, number], title: "Surge · Indiranagar", value: "1.4×", accent: "#E9A23B" },
    ],
    [],
  );

  return (
    <>
      <ambientLight intensity={1.05} />
      <directionalLight position={[4, 8, 6]} intensity={2.1} color="#FFF4E2" />
      <directionalLight position={[-5, 3, -4]} intensity={0.7} color="#FFB4A0" />

      {/* Graphic sun behind the rider */}
      <mesh position={[0.4, 2.0, -3.4]}>
        <circleGeometry args={[2.05, 64]} />
        <meshBasicMaterial color="#F3B39C" transparent opacity={0.55} />
      </mesh>
      <mesh position={[0.4, 2.0, -3.5]}>
        <ringGeometry args={[2.2, 2.24, 64]} />
        <meshBasicMaterial color="#E63B2E" transparent opacity={0.28} />
      </mesh>

      <Road reduce={reduce} />
      <ScooterAndRider reduce={reduce} compact={compact} />
      <ContactShadows position={[0, 0.015, 0]} opacity={0.32} scale={7.5} blur={2.6} far={3.2} color="#2A1B12" />

      <HexTile position={[-2.5, 1.55, -1.2]} color="#E63B2E" delay={0} reduce={reduce} />
      <HexTile position={[2.55, 2.0, -1.6]} color="#2F6B4F" delay={1.2} reduce={reduce} />
      <HexTile position={[-2.2, 3.05, -2.0]} color="#E9A23B" delay={2.1} reduce={reduce} />
      <HexTile position={[2.35, 0.9, -1.1]} color="#F6F1E7" delay={0.6} reduce={reduce} />

      {!compact
        ? chips.map((chip) => <OrderChip key={chip.title} {...chip} reduce={reduce} />)
        : null}

      <CameraRig reduce={reduce} compact={compact} />
    </>
  );
}

function supportsWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

function SceneFallback() {
  return (
    <div className="flex h-full w-full items-center justify-center">
      <svg viewBox="0 0 320 220" className="h-full max-h-[300px] w-full max-w-[420px]" role="img" aria-label="Illustration of a delivery rider on a scooter">
        <circle cx="190" cy="96" r="78" fill="#F3B39C" opacity="0.6" />
        <rect x="20" y="176" width="280" height="18" rx="9" fill="#221C17" />
        <path d="M60 185h28M120 185h28M180 185h28M240 185h28" stroke="#F6F1E7" strokeWidth="3" strokeLinecap="round" opacity="0.7" />
        <circle cx="112" cy="160" r="24" fill="#17130F" />
        <circle cx="112" cy="160" r="9" fill="#F6F1E7" />
        <circle cx="226" cy="160" r="24" fill="#17130F" />
        <circle cx="226" cy="160" r="9" fill="#F6F1E7" />
        <rect x="96" y="118" width="140" height="34" rx="16" fill="#E63B2E" />
        <rect x="206" y="86" width="26" height="62" rx="12" fill="#E63B2E" />
        <rect x="64" y="76" width="54" height="54" rx="10" fill="#F6F1E7" />
        <rect x="64" y="76" width="54" height="14" rx="6" fill="#E63B2E" />
        <rect x="118" y="62" width="40" height="62" rx="18" fill="#E63B2E" transform="rotate(10 138 93)" />
        <circle cx="150" cy="48" r="20" fill="#C98B63" />
        <path d="M130 46a20 20 0 0 1 40 0v-4a20 20 0 0 0-40 0v4Z" fill="#17130F" />
        <path d="M150 82l48 28" stroke="#E63B2E" strokeWidth="14" strokeLinecap="round" />
        <path d="M126 122l24 22-6 20" stroke="#17130F" strokeWidth="16" strokeLinecap="round" fill="none" />
      </svg>
    </div>
  );
}

export function RiderScene({ variant = "hero" }: { variant?: Variant }) {
  const reduce = useReducedMotion() ?? false;
  const [webgl] = useState(() => supportsWebGL());
  const compact = variant === "compact";

  if (!webgl) return <SceneFallback />;

  return (
    <div className="h-full w-full" aria-hidden="true">
      <Canvas
        dpr={[1, compact ? 1.4 : 1.7]}
        camera={{ position: [0, compact ? 2.0 : 2.15, compact ? 7.6 : 8.8], fov: 32, near: 0.1, far: 60 }}
        gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
        style={{ background: "transparent" }}
      >
        <Suspense fallback={null}>
          <Scene reduce={reduce} compact={compact} />
        </Suspense>
      </Canvas>
    </div>
  );
}
