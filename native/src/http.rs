// The same API on http://127.0.0.1:7461, for Boita, the MCP and scripts. Localhost only.
// If something else already has the port (the old Node server), the window still works.

use crate::store::{Brain, route};
use serde_json::Value;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;

pub fn serve(brain: Arc<Brain>, port: u16) {
    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("brainMapping: API not served on :{port} ({e})");
            return;
        }
    };
    for stream in listener.incoming().flatten() {
        let b = brain.clone();
        std::thread::spawn(move || {
            let _ = handle(stream, &b);
        });
    }
}

fn handle(mut stream: TcpStream, b: &Brain) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let (method, target) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("/").to_string());
    let mut len = 0usize;
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h)? == 0 || h == "\r\n" || h == "\n" {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut body = vec![0u8; len.min(8 << 20)];
    reader.read_exact(&mut body)?;
    let json: Value = if body.is_empty() { Value::Null } else { serde_json::from_slice(&body).unwrap_or(Value::Null) };
    let (code, out) = if target.starts_with("/api/") {
        route(b, &method, &target, json)
    } else {
        (404, serde_json::json!({ "error": "no such route" }))
    };
    let text = out.to_string();
    write!(
        stream,
        "HTTP/1.1 {code} {}\r\ncontent-type: application/json\r\naccess-control-allow-origin: http://127.0.0.1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
        if code == 200 { "OK" } else { "Error" },
        text.len()
    )?;
    stream.flush()
}
