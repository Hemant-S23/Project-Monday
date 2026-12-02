/**
 * PROJECT MONDAY — THREE.JS 3D HERO VISUALIZER
 * Interactive glowing particle terrain & volatility landscape.
 * Responds smoothly to cursor velocity and simulated market ticks.
 * Zero-lag architecture with low-power WebGL and tab-visibility auto-pause.
 */

// Direct CDN module import guarantees 100% native ESM resolution in vanilla browser without bundler
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';

export class Hero3DVisualizer {
  constructor(canvasContainerId) {
    this.container = document.getElementById(canvasContainerId);
    if (!this.container) return;

    // Check prefers-reduced-motion
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }

    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.particles = null;
    this._cols = 48;
    this._rows = 24;
    this.particleCount = this._cols * this._rows;
    this.mouseX = 0;
    this.mouseY = 0;
    this.targetMouseX = 0;
    this.targetMouseY = 0;
    this.clock = new THREE.Clock();
    this.animFrameId = null;
    this._isDestroyed = false;
    this._isScrolling = false;
    this._isInViewport = true;
    this._scrollTimeout = null;
    this._observer = null;
    this._lastFrameTime = 0;

    // Bound listeners for clean lifecycle
    this._onMouseMove = this._onMouseMove.bind(this);
    this._onResize = this._onResize.bind(this);
    this._onScroll = this._onScroll.bind(this);
    this._onVisibilityChange = this._onVisibilityChange.bind(this);

    this.init();
  }

  init() {
    try {
      const width = this.container.clientWidth || window.innerWidth;
      const height = this.container.clientHeight || window.innerHeight;

      // 1. Scene & Perspective Camera
      this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(60, width / Math.max(height, 1), 0.1, 1000);
      this.camera.position.z = 140;
      this.camera.position.y = 45;
      this.camera.lookAt(0, 0, 0);

      // 2. High-Efficiency Renderer (low-power, zero-lag antialias clamp)
      this.renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: false,
        powerPreference: 'low-power',
        preserveDrawingBuffer: false
      });
      this.renderer.setSize(width, height);
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
      
      const canvasEl = this.renderer.domElement;
      canvasEl.style.width = '100%';
      canvasEl.style.height = '100%';
      canvasEl.style.display = 'block';
      canvasEl.style.pointerEvents = 'none';

      // Clean container if re-initialized
      this.container.innerHTML = '';
      this.container.appendChild(canvasEl);

      // 3. Procedural Particle Terrain (Grid of Market Liquidity Waves)
      const geometry = new THREE.BufferGeometry();
      const positions = new Float32Array(this.particleCount * 3);
      const colors = new Float32Array(this.particleCount * 3);

      const cols = this._cols;
      const rows = this._rows;
      const spacing = 5.4;

      const colorEmerald = new THREE.Color(0x10b981);
      const colorCyan = new THREE.Color(0x06b6d4);
      const colorViolet = new THREE.Color(0x8b5cf6);

      let idx = 0;
      for (let i = 0; i < cols; i++) {
        for (let j = 0; j < rows; j++) {
          const x = (i - cols / 2) * spacing;
          const z = (j - rows / 2) * spacing;
          const y = Math.sin(i * 0.2) * Math.cos(j * 0.2) * 8;

          positions[idx * 3] = x;
          positions[idx * 3 + 1] = y;
          positions[idx * 3 + 2] = z;

          // Gradient interpolation across grid
          const lerpFactor = i / cols;
          const col = lerpFactor < 0.6 
            ? colorEmerald.clone().lerp(colorCyan, lerpFactor / 0.6) 
            : colorCyan.clone().lerp(colorViolet, (lerpFactor - 0.6) / 0.4);

          colors[idx * 3] = col.r;
          colors[idx * 3 + 1] = col.g;
          colors[idx * 3 + 2] = col.b;

          idx++;
        }
      }

      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

      // Custom Particle Material with Additive Blending
      const material = new THREE.PointsMaterial({
        size: 2.2,
        vertexColors: true,
        transparent: true,
        opacity: 0.65,
        blending: THREE.AdditiveBlending,
        depthWrite: false
      });

      this.particles = new THREE.Points(geometry, material);
      this.scene.add(this.particles);

      // 4. Mouse Tracking for Subtle Parallax
      window.addEventListener('mousemove', this._onMouseMove, { passive: true });

      // 5. Scroll Yield: pause 3D mesh rendering during scroll for buttery 60 FPS viewport scrolling
      window.addEventListener('scroll', this._onScroll, { passive: true });
      const vp = document.getElementById('saas_main_viewport');
      if (vp) vp.addEventListener('scroll', this._onScroll, { passive: true });

      // 6. Resize & Visibility Lifecycle
      window.addEventListener('resize', this._onResize, { passive: true });
      document.addEventListener('visibilitychange', this._onVisibilityChange, { passive: true });

      // 7. Pause WebGL completely whenever Hero scrolls out of viewport (0% offscreen GPU burn)
      if ('IntersectionObserver' in window) {
        this._observer = new IntersectionObserver((entries) => {
          const entry = entries && entries[0];
          const visible = !!(entry && entry.isIntersecting);
          this._isInViewport = visible;
          if (visible && !this.animFrameId && !document.hidden && !this._isDestroyed) {
            this.animate();
          } else if (!visible && this.animFrameId) {
            cancelAnimationFrame(this.animFrameId);
            this.animFrameId = null;
          }
        }, { threshold: 0.01 });
        this._observer.observe(this.container);
      }

      // 8. Start Loop
      this.animate();
    } catch (err) {
      console.warn('[Hero3DVisualizer] WebGL initialization skipped:', err);
    }
  }

  _onVisibilityChange() {
    if (document.hidden) {
      if (this.animFrameId) {
        cancelAnimationFrame(this.animFrameId);
        this.animFrameId = null;
      }
    } else if (this._isInViewport && !this.animFrameId && !this._isDestroyed) {
      this.animate();
    }
  }

  _onScroll() {
    this._isScrolling = true;
    clearTimeout(this._scrollTimeout);
    this._scrollTimeout = setTimeout(() => {
      this._isScrolling = false;
    }, 120);
  }

  _onMouseMove(e) {
    this.targetMouseX = (e.clientX - window.innerWidth / 2) * 0.04;
    this.targetMouseY = (e.clientY - window.innerHeight / 2) * 0.04;
  }

  _onResize() {
    if (!this.container || !this.renderer || !this.camera) return;
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width === 0 || height === 0) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  animate() {
    if (this._isDestroyed || document.hidden || !this._isInViewport) {
      this.animFrameId = null;
      return;
    }

    this.animFrameId = requestAnimationFrame(() => this.animate());

    // Zero-lag optimization: Skip rendering frame while viewport is scrolling
    if (this._isScrolling) return;

    // Cap background 3D particle mesh at ~28 FPS to yield main-thread and GPU cycles to UI & charts
    const now = performance.now();
    if (now - this._lastFrameTime < 36) return;
    this._lastFrameTime = now;

    const elapsed = this.clock.getElapsedTime();

    // Smooth cursor interpolation
    this.mouseX += (this.targetMouseX - this.mouseX) * 0.05;
    this.mouseY += (this.targetMouseY - this.mouseY) * 0.05;

    this.particles.rotation.y = elapsed * 0.05 + this.mouseX * 0.01;
    this.particles.rotation.x = 0.2 + this.mouseY * 0.01;

    // Organic wave ripple across particles (optimized outer loop sin calculation)
    const positions = this.particles.geometry.attributes.position.array;
    const cols = this._cols;
    const rows = this._rows;
    let idx = 0;

    for (let i = 0; i < cols; i++) {
      const sinI = Math.sin(i * 0.28 + elapsed * 1.45) * 6;
      for (let j = 0; j < rows; j++) {
        const wave = sinI * Math.cos(j * 0.22 + elapsed * 1.15);
        positions[idx * 3 + 1] = wave;
        idx++;
      }
    }
    this.particles.geometry.attributes.position.needsUpdate = true;

    this.renderer.render(this.scene, this.camera);
  }

  destroy() {
    this._isDestroyed = true;
    if (this.animFrameId) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
    if (this._observer) {
      this._observer.disconnect();
      this._observer = null;
    }
    document.removeEventListener('visibilitychange', this._onVisibilityChange);
    window.removeEventListener('mousemove', this._onMouseMove);
    window.removeEventListener('scroll', this._onScroll);
    const vp = document.getElementById('saas_main_viewport');
    if (vp) vp.removeEventListener('scroll', this._onScroll);
    window.removeEventListener('resize', this._onResize);

    if (this.particles) {
      if (this.particles.geometry) this.particles.geometry.dispose();
      if (this.particles.material) this.particles.material.dispose();
    }
    if (this.renderer) {
      this.renderer.dispose();
      if (this.renderer.domElement && this.renderer.domElement.parentNode) {
        this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
      }
    }
  }
}
