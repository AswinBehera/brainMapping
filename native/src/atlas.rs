// Contact sheets: every thumbnail cropped square to TILE px and packed onto a few JPEG pages,
// so the board draws 2,000+ sparks from a handful of images instead of 2,000 files.
// Rebuilt only when the thumbnails change (count or newest mtime); kept in data/atlas.

use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const TILE: u32 = 80;
const PAGE: u32 = 2048;

fn signature(files: &[PathBuf]) -> String {
    let newest = files
        .iter()
        .filter_map(|f| f.metadata().ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .max()
        .unwrap_or(0);
    format!("{}:{}:{}", files.len(), newest, TILE)
}

pub fn build(data: &Path) -> Result<Value, String> {
    let tdir = data.join("media/t");
    let out = data.join("atlas");
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let mut files: Vec<PathBuf> = std::fs::read_dir(&tdir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jpg"))
        .collect();
    files.sort();
    let sig = signature(&files);
    let manifest = out.join("manifest.json");
    if let Ok(old) = std::fs::read_to_string(&manifest).map(|s| serde_json::from_str::<Value>(&s)) {
        if let Ok(old) = old {
            if old.get("sig").and_then(|s| s.as_str()) == Some(sig.as_str()) {
                return Ok(old);
            }
        }
    }

    // decode + crop + shrink on every core
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let chunk = files.len().div_ceil(threads).max(1);
    let tiles: Vec<Option<image::RgbImage>> = std::thread::scope(|sc| {
        let handles: Vec<_> = files
            .chunks(chunk)
            .map(|part| {
                sc.spawn(move || {
                    part.iter()
                        .map(|f| {
                            let img = image::open(f).ok()?.to_rgb8();
                            let (w, h) = img.dimensions();
                            let side = w.min(h);
                            let crop = image::imageops::crop_imm(&img, (w - side) / 2, (h - side) / 2, side, side).to_image();
                            Some(image::imageops::thumbnail(&crop, TILE, TILE))
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    });

    let cols = PAGE / TILE;
    let per = (cols * cols) as usize;
    let mut map = Map::new();
    let mut pages = Vec::new();
    let ok: Vec<(usize, &image::RgbImage)> = tiles.iter().enumerate().filter_map(|(i, t)| t.as_ref().map(|t| (i, t))).collect();
    for (pi, group) in ok.chunks(per).enumerate() {
        let rows = (group.len() as u32).div_ceil(cols);
        let mut page = image::RgbImage::from_pixel(PAGE, rows * TILE, image::Rgb([241, 235, 223]));
        for (k, (fi, tile)) in group.iter().enumerate() {
            let (cx, cy) = ((k as u32 % cols) * TILE, (k as u32 / cols) * TILE);
            image::imageops::replace(&mut page, *tile, cx as i64, cy as i64);
            let name = files[*fi].file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            map.insert(name, json!([pi, k]));
        }
        let file = out.join(format!("page-{pi}.jpg"));
        let mut buf = std::io::BufWriter::new(std::fs::File::create(&file).map_err(|e| e.to_string())?);
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 84)
            .encode_image(&page)
            .map_err(|e| e.to_string())?;
        pages.push(json!({ "file": file.to_string_lossy(), "w": PAGE, "h": rows * TILE }));
    }
    let m = json!({ "sig": sig, "tile": TILE, "cols": cols, "pages": pages, "map": map });
    std::fs::write(&manifest, m.to_string()).map_err(|e| e.to_string())?;
    Ok(m)
}
