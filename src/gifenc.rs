//! GIF encoder built for Steam's file size limits.
//!
//! Frames arrive one by one from the UI and are spooled to disk, so memory use stays at about
//! one frame. The encoder then retries with stronger settings until the file fits.

use crate::{net::Res, store};
use serde::Serialize;
use std::{
    fs::File,
    io::{BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
};

pub struct Job {
    w: usize,
    h: usize,
    delay: u16,
    limit: u64,
    hex: bool,
    keep_rate: bool,
    name: String,
    frames: usize,
    spool: PathBuf,
    out: BufWriter<File>,
    samples: Vec<u8>,
}

#[derive(Serialize)]
pub struct Done {
    pub file: String,
    pub size: u64,
    pub fits: bool,
}

/// How hard to compress. Later entries are smaller and look worse.
struct Level {
    colors: usize,
    /// A pixel is only redrawn when a channel moved by more than this.
    threshold: i32,
    /// Keep every n-th frame.
    step: usize,
    dither: i32,
}

/// The settings to try, in order. With `keep_rate` the user picked a frame rate, so colours go first
/// and frames are only dropped when nothing else fits. Otherwise both give way in turn.
fn levels(delay: u16, keep_rate: bool) -> Vec<Level> {
    let level = |colors, threshold, step, dither| Level { colors, threshold, step, dither };
    // How many frames to merge to show each for at least `d` hundredths of a second.
    let step = |d: u16| d.div_ceil(delay.max(1)) as usize;
    let mut list = vec![level(255, 5, 1, 4), level(192, 10, 1, 4), level(128, 16, 1, 3)];
    if keep_rate {
        list.extend([level(96, 22, 1, 0), level(64, 28, 1, 0), level(48, 34, 1, 0), level(32, 42, 1, 0), level(16, 56, 1, 0)]);
        list.extend([2, 4, 8].map(|n| level(16, 56, n, 0)));
        return list;
    }
    for s in [2, 4] {
        if s < step(8) {
            list.extend([level(192, 10, s, 4), level(128, 16, s, 3)]);
        }
    }
    let s = step(8);
    if s > 1 {
        list.extend([level(192, 10, s, 4), level(128, 16, s, 3)]);
    }
    list.extend([
        level(96, 22, s, 0),
        level(64, 26, s, 0),
        level(48, 32, step(12), 0),
        level(32, 42, step(16), 0),
        level(16, 56, step(20), 0),
        level(16, 56, step(40), 0),
    ]);
    list
}

impl Job {
    pub fn new(id: u64, w: usize, h: usize, delay: u16, limit: u64, hex: bool, keep_rate: bool, name: String) -> Res<Self> {
        if w == 0 || h == 0 || w > 4096 || h > 16384 {
            return Err("Unsupported image size.".into());
        }
        let spool = store::sub("temp").join(format!("frames-{id}.raw"));
        let file = File::create(&spool).map_err(|e| e.to_string())?;
        Ok(Self {
            w,
            h,
            delay,
            limit,
            hex,
            keep_rate,
            name,
            frames: 0,
            spool,
            out: BufWriter::with_capacity(1 << 20, file),
            samples: Vec::new(),
        })
    }

    /// Adds one RGBA frame.
    pub fn push(&mut self, rgba: &[u8]) -> Res<()> {
        if rgba.len() != self.w * self.h * 4 {
            return Err("Frame has the wrong size.".into());
        }
        let mut rgb = Vec::with_capacity(self.w * self.h * 3);
        for p in rgba.chunks_exact(4) {
            rgb.extend_from_slice(&p[..3]);
        }
        self.out.write_all(&rgb).map_err(|e| e.to_string())?;
        // Sample about 4000 pixels of each frame for the shared palette.
        let stride = ((self.w * self.h) / 4000).max(1);
        let offset = (self.frames * 7) % stride;
        for p in rgba.chunks_exact(4).skip(offset).step_by(stride) {
            self.samples.extend_from_slice(&[p[0], p[1], p[2], 255]);
        }
        self.frames += 1;
        Ok(())
    }

    /// Throws the job away, with its frames on disk.
    pub fn discard(self) {
        drop(self.out);
        let _ = std::fs::remove_file(&self.spool);
    }

    pub fn finish(mut self, out_dir: &Path) -> Res<Done> {
        self.out.flush().map_err(|e| e.to_string())?;
        let result = self.encode(out_dir);
        let _ = std::fs::remove_file(&self.spool);
        result
    }

    fn encode(&self, out_dir: &Path) -> Res<Done> {
        if self.frames == 0 {
            return Err("There were no frames to encode.".into());
        }
        let levels = levels(self.delay, self.keep_rate);
        let mut level = 0;
        let mut data;
        loop {
            let size;
            (data, size) = self.attempt(&levels[level], level + 1 == levels.len())?;
            if size <= self.limit || level + 1 == levels.len() {
                break;
            }
            // Far over the limit: skip ahead instead of trying every step.
            let ratio = size as f64 / self.limit as f64;
            let jump = if ratio > 4.0 { 3 } else if ratio > 2.0 { 2 } else { 1 };
            level = (level + jump).min(levels.len() - 1);
        }
        if self.hex {
            if let Some(last) = data.last_mut() {
                *last = 0x21;
            }
        }
        let file = format!("{}-{}.gif", self.name, crate::store::hash(&data));
        std::fs::write(out_dir.join(&file), &data).map_err(|e| e.to_string())?;
        Ok(Done {
            file,
            size: data.len() as u64,
            fits: data.len() as u64 <= self.limit,
        })
    }

    /// Returns the GIF and its size. Unless this is the `last` level, an attempt that is clearly
    /// going to be too big stops early and returns the size it would have had.
    fn attempt(&self, level: &Level, last: bool) -> Res<(Vec<u8>, u64)> {
        let io = |e: std::io::Error| e.to_string();
        let gif_err = |e: gif::EncodingError| e.to_string();

        let quant = color_quant::NeuQuant::new(10, level.colors, &self.samples);
        let palette = quant.color_map_rgb();
        let colors = palette.len() / 3;
        let clear = colors as u8; // One extra slot: "same as before".
        let mut full_palette = palette.clone();
        full_palette.extend_from_slice(&[0, 0, 0]);
        let mut lookup = Lookup::new(&palette);

        let (w, h) = (self.w, self.h);
        let mut reader = BufReader::with_capacity(1 << 20, File::open(&self.spool).map_err(io)?);
        let mut frame = vec![0u8; w * h * 3];
        let mut shown = vec![0u8; w * h * 3];
        let mut index = vec![0u8; w * h];

        let mut data = Vec::new();
        let mut first_size = 0.0;
        {
            let mut enc = gif::Encoder::new(&mut data, w as u16, h as u16, &full_palette).map_err(gif_err)?;
            enc.set_repeat(gif::Repeat::Infinite).map_err(gif_err)?;
            for n in 0..self.frames {
                reader.read_exact(&mut frame).map_err(io)?;
                if n % level.step != 0 {
                    continue;
                }
                let first = n == 0;
                let (mut x0, mut y0, mut x1, mut y1) = (w, h, 0usize, 0usize);
                for y in 0..h {
                    for x in 0..w {
                        let i = y * w + x;
                        let p = i * 3;
                        let (src, old) = (&frame[p..p + 3], &shown[p..p + 3]);
                        let moved = (0..3)
                            .map(|c| (src[c] as i32 - old[c] as i32).abs())
                            .max()
                            .unwrap_or(0);
                        if !first && moved <= level.threshold {
                            index[i] = clear;
                            continue;
                        }
                        let d = if level.dither > 0 {
                            BAYER[y & 3][x & 3] * level.dither / 16
                        } else {
                            0
                        };
                        let fix = |v: u8| (v as i32 + d).clamp(0, 255) as u8;
                        index[i] = lookup.nearest(fix(src[0]), fix(src[1]), fix(src[2]));
                        shown[p..p + 3].copy_from_slice(&frame[p..p + 3]);
                        x0 = x0.min(x);
                        y0 = y0.min(y);
                        x1 = x1.max(x + 1);
                        y1 = y1.max(y + 1);
                    }
                }
                if x1 == 0 {
                    // Nothing changed. A 1x1 frame keeps the timing right.
                    (x0, y0, x1, y1) = (0, 0, 1, 1);
                }
                let (fw, fh) = (x1 - x0, y1 - y0);
                let mut buffer = Vec::with_capacity(fw * fh);
                for y in y0..y1 {
                    buffer.extend_from_slice(&index[y * w + x0..y * w + x1]);
                }
                // The last kept frame may stand in for fewer source frames.
                let covers = level.step.min(self.frames - n) as u16;
                enc.write_frame(&gif::Frame {
                    delay: self.delay * covers,
                    dispose: gif::DisposalMethod::Keep,
                    transparent: (!first).then_some(clear),
                    left: x0 as u16,
                    top: y0 as u16,
                    width: fw as u16,
                    height: fh as u16,
                    buffer: buffer.into(),
                    ..Default::default()
                })
                .map_err(gif_err)?;
                let len = enc.get_ref().len() as f64;
                if first {
                    first_size = len;
                    continue;
                }
                let part = n as f64 / (self.frames - 1) as f64;
                let expected = first_size + (len - first_size) / part;
                let limit = self.limit as f64;
                let hopeless = len > limit || (part > 0.2 && expected > limit * 1.5) || (part > 0.5 && expected > limit * 1.15);
                if !last && hopeless {
                    return Ok((Vec::new(), expected.max(len).max(limit + 1.0) as u64));
                }
            }
        }
        let size = data.len() as u64;
        Ok((data, size))
    }
}

const BAYER: [[i32; 4]; 4] = [[-8, 0, -6, 2], [4, -4, 6, -2], [-5, 3, -7, 1], [7, -1, 5, -3]];

/// Nearest palette colour with a cache over 18-bit colour.
struct Lookup<'a> {
    palette: &'a [u8],
    cache: Vec<u16>,
}

impl<'a> Lookup<'a> {
    fn new(palette: &'a [u8]) -> Self {
        Self { palette, cache: vec![u16::MAX; 1 << 18] }
    }

    fn nearest(&mut self, r: u8, g: u8, b: u8) -> u8 {
        let key = ((r as usize >> 2) << 12) | ((g as usize >> 2) << 6) | (b as usize >> 2);
        if self.cache[key] != u16::MAX {
            return self.cache[key] as u8;
        }
        let (r, g, b) = (r as i32, g as i32, b as i32);
        let mut best = (i32::MAX, 0usize);
        for (i, c) in self.palette.chunks_exact(3).enumerate() {
            let (dr, dg, db) = (r - c[0] as i32, g - c[1] as i32, b - c[2] as i32);
            let dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
            if dist < best.0 {
                best = (dist, i);
            }
        }
        self.cache[key] = best.1 as u16;
        best.1 as u8
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_and_fits() {
        let dir = std::env::temp_dir();
        std::env::set_var("LOCALAPPDATA", &dir);
        let (w, h) = (120, 200);
        let mut job = Job::new(1, w, h, 10, 60_000, true, false, "t".into()).unwrap();
        for n in 0..12usize {
            let mut f = Vec::new();
            for y in 0..h {
                for x in 0..w {
                    f.extend_from_slice(&[(x * 2) as u8, (y + n * 9) as u8, ((x ^ y) + n * 5) as u8, 255]);
                }
            }
            job.push(&f).unwrap();
        }
        let done = job.finish(&dir).unwrap();
        let mut bytes = std::fs::read(dir.join(&done.file)).unwrap();
        assert_eq!(*bytes.last().unwrap(), 0x21);
        *bytes.last_mut().unwrap() = 0x3b;
        let mut opts = gif::DecodeOptions::new();
        opts.set_color_output(gif::ColorOutput::RGBA);
        let mut dec = opts.read_info(&bytes[..]).unwrap();
        let (mut frames, mut time) = (0, 0);
        while let Some(f) = dec.read_next_frame().unwrap() {
            frames += 1;
            time += f.delay;
        }
        assert!(frames > 0 && time == 120, "frames {frames} time {time}");
        assert_eq!(done.size, bytes.len() as u64);
    }
}
