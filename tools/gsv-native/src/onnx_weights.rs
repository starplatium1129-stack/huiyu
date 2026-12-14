//! Minimal zero-dependency ONNX protobuf initializer reader for GPT-SoVITS T2S models.
//!
//! Reads the exact weights already verified by `voice.manifest.json` from:
//! - `t2s_text_embed.onnx`
//! - `t2s_audio_embed.onnx`
//! - `t2s_step.onnx`

use std::{collections::HashMap, fs, path::Path};

// ONNX TensorProto DataType enum values
const DTYPE_FLOAT: u64 = 1;
const DTYPE_FLOAT16: u64 = 10;

fn read_varint(buf: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut val = 0u64;
    let mut shift = 0u32;
    while *pos < buf.len() {
        let b = buf[*pos];
        *pos += 1;
        val |= ((b & 0x7f) as u64) << shift;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift >= 64 {
            return Err("protobuf varint overflow".into());
        }
    }
    Err("unexpected EOF reading protobuf varint".into())
}

fn read_bytes<'a>(buf: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    let len = read_varint(buf, pos)? as usize;
    let end = pos
        .checked_add(len)
        .ok_or_else(|| "protobuf length overflow".to_string())?;
    if end > buf.len() {
        return Err("unexpected EOF reading protobuf bytes".into());
    }
    let slice = &buf[*pos..end];
    *pos = end;
    Ok(slice)
}

fn skip_field(buf: &[u8], pos: &mut usize, wire: u64) -> Result<(), String> {
    match wire {
        0 => {
            let _ = read_varint(buf, pos)?;
            Ok(())
        }
        1 => {
            if *pos + 8 > buf.len() {
                return Err("unexpected EOF skipping fixed64".into());
            }
            *pos += 8;
            Ok(())
        }
        2 => {
            let _ = read_bytes(buf, pos)?;
            Ok(())
        }
        5 => {
            if *pos + 4 > buf.len() {
                return Err("unexpected EOF skipping fixed32".into());
            }
            *pos += 4;
            Ok(())
        }
        other => Err(format!("unsupported protobuf wire type {other}")),
    }
}

struct RawTensor<'a> {
    name: String,
    dtype: u64,
    dims: Vec<usize>,
    raw: Option<&'a [u8]>,
    floats: Vec<f32>,
}

impl<'a> RawTensor<'a> {
    fn as_f32(&self) -> Result<Vec<f32>, String> {
        if self.dtype != DTYPE_FLOAT {
            return Err(format!("tensor {} expected f32, got dtype {}", self.name, self.dtype));
        }
        if let Some(raw) = self.raw {
            if raw.len() % 4 != 0 {
                return Err(format!("tensor {} unaligned f32 raw_data", self.name));
            }
            let mut out = Vec::with_capacity(raw.len() / 4);
            for chunk in raw.chunks_exact(4) {
                out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
            }
            return Ok(out);
        }
        Ok(self.floats.clone())
    }

    fn as_f16_bits(&self) -> Result<&'a [u8], String> {
        if self.dtype != DTYPE_FLOAT16 {
            return Err(format!("tensor {} expected f16, got dtype {}", self.name, self.dtype));
        }
        self.raw
            .ok_or_else(|| format!("tensor {} missing raw_data for f16", self.name))
    }
}

fn parse_tensor<'a>(buf: &'a [u8]) -> Result<RawTensor<'a>, String> {
    let mut pos = 0usize;
    let mut dims = Vec::new();
    let mut dtype = 0u64;
    let mut name = String::new();
    let mut raw = None;
    let mut floats = Vec::new();

    while pos < buf.len() {
        let tag = read_varint(buf, &mut pos)?;
        let field = tag >> 3;
        let wire = tag & 7;
        match (field, wire) {
            (1, 0) => dims.push(read_varint(buf, &mut pos)? as usize),
            (1, 2) => {
                let packed = read_bytes(buf, &mut pos)?;
                let mut q = 0usize;
                while q < packed.len() {
                    dims.push(read_varint(packed, &mut q)? as usize);
                }
            }
            (2, 0) => dtype = read_varint(buf, &mut pos)?,
            (4, 5) => {
                if pos + 4 > buf.len() {
                    return Err("EOF reading float_data".into());
                }
                floats.push(f32::from_le_bytes(buf[pos..pos + 4].try_into().unwrap()));
                pos += 4;
            }
            (4, 2) => {
                let packed = read_bytes(buf, &mut pos)?;
                for chunk in packed.chunks_exact(4) {
                    floats.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                }
            }
            (8, 2) => {
                let b = read_bytes(buf, &mut pos)?;
                name = std::str::from_utf8(b)
                    .map_err(|e| format!("invalid tensor name utf8: {e}"))?
                    .to_owned();
            }
            (9, 2) => raw = Some(read_bytes(buf, &mut pos)?),
            _ => skip_field(buf, &mut pos, wire)?,
        }
    }
    Ok(RawTensor {
        name,
        dtype,
        dims,
        raw,
        floats,
    })
}

struct ParsedNode<'a> {
    op: String,
    inputs: Vec<String>,
    outputs: Vec<String>,
    f_attrs: HashMap<String, f32>,
    t_attrs: HashMap<String, RawTensor<'a>>,
}

fn parse_attr<'a>(buf: &'a [u8]) -> Result<(String, Option<f32>, Option<RawTensor<'a>>), String> {
    let mut pos = 0usize;
    let mut name = String::new();
    let mut fval = None;
    let mut tval = None;
    while pos < buf.len() {
        let tag = read_varint(buf, &mut pos)?;
        let field = tag >> 3;
        let wire = tag & 7;
        match (field, wire) {
            (1, 2) => {
                let b = read_bytes(buf, &mut pos)?;
                name = std::str::from_utf8(b)
                    .map_err(|e| format!("invalid attr name: {e}"))?
                    .to_owned();
            }
            (2, 5) => {
                if pos + 4 > buf.len() {
                    return Err("EOF reading attr float".into());
                }
                fval = Some(f32::from_le_bytes(buf[pos..pos + 4].try_into().unwrap()));
                pos += 4;
            }
            (5, 2) => {
                let tb = read_bytes(buf, &mut pos)?;
                tval = Some(parse_tensor(tb)?);
            }
            _ => skip_field(buf, &mut pos, wire)?,
        }
    }
    Ok((name, fval, tval))
}

fn parse_node<'a>(buf: &'a [u8]) -> Result<ParsedNode<'a>, String> {
    let mut pos = 0usize;
    let mut op = String::new();
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    let mut f_attrs = HashMap::new();
    let mut t_attrs = HashMap::new();
    while pos < buf.len() {
        let tag = read_varint(buf, &mut pos)?;
        let field = tag >> 3;
        let wire = tag & 7;
        match (field, wire) {
            (1, 2) => {
                let b = read_bytes(buf, &mut pos)?;
                inputs.push(std::str::from_utf8(b).unwrap_or_default().to_owned());
            }
            (2, 2) => {
                let b = read_bytes(buf, &mut pos)?;
                outputs.push(std::str::from_utf8(b).unwrap_or_default().to_owned());
            }
            (4, 2) => {
                let b = read_bytes(buf, &mut pos)?;
                op = std::str::from_utf8(b).unwrap_or_default().to_owned();
            }
            (5, 2) => {
                let ab = read_bytes(buf, &mut pos)?;
                let (name, fval, tval) = parse_attr(ab)?;
                if let Some(f) = fval {
                    f_attrs.insert(name.clone(), f);
                }
                if let Some(t) = tval {
                    t_attrs.insert(name, t);
                }
            }
            _ => skip_field(buf, &mut pos, wire)?,
        }
    }
    Ok(ParsedNode {
        op,
        inputs,
        outputs,
        f_attrs,
        t_attrs,
    })
}

struct ParsedGraph<'a> {
    nodes: Vec<ParsedNode<'a>>,
    inits: HashMap<String, RawTensor<'a>>,
}

fn parse_onnx_graph<'a>(buf: &'a [u8]) -> Result<ParsedGraph<'a>, String> {
    let mut pos = 0usize;
    let mut graph_bytes: Option<&'a [u8]> = None;
    while pos < buf.len() {
        let tag = read_varint(buf, &mut pos)?;
        let field = tag >> 3;
        let wire = tag & 7;
        if field == 7 && wire == 2 {
            graph_bytes = Some(read_bytes(buf, &mut pos)?);
        } else {
            skip_field(buf, &mut pos, wire)?;
        }
    }
    let gb = graph_bytes.ok_or("ONNX model missing GraphProto")?;
    let mut nodes = Vec::new();
    let mut inits = HashMap::new();
    let mut gpos = 0usize;
    while gpos < gb.len() {
        let tag = read_varint(gb, &mut gpos)?;
        let field = tag >> 3;
        let wire = tag & 7;
        match (field, wire) {
            (1, 2) => {
                let nb = read_bytes(gb, &mut gpos)?;
                nodes.push(parse_node(nb)?);
            }
            (5, 2) => {
                let tb = read_bytes(gb, &mut gpos)?;
                let t = parse_tensor(tb)?;
                inits.insert(t.name.clone(), t);
            }
            _ => skip_field(gb, &mut gpos, wire)?,
        }
    }
    Ok(ParsedGraph { nodes, inits })
}

fn extract_mul_scalar_const(graph: &ParsedGraph<'_>, mul_node_input_prefix: &str) -> f32 {
    let mut const_f32: HashMap<&str, f32> = HashMap::new();
    for node in &graph.nodes {
        if node.op == "Constant"
            && let Some(out) = node.outputs.first()
            && let Some(t) = node.t_attrs.get("value")
            && t.dtype == DTYPE_FLOAT
            && let Ok(vals) = t.as_f32()
            && let Some(&v) = vals.first()
        {
            const_f32.insert(out.as_str(), v);
        }
    }
    for node in &graph.nodes {
        if node.op == "Mul"
            && node.inputs.len() == 2
            && (node.inputs[0].contains(mul_node_input_prefix)
                || node.inputs[1].contains(mul_node_input_prefix))
        {
            if let Some(&v) = const_f32.get(node.inputs[1].as_str()) {
                return v;
            }
            if let Some(&v) = const_f32.get(node.inputs[0].as_str()) {
                return v;
            }
        }
    }
    1.0
}

pub struct TextEmbedTable {
    pub word_embeddings: Vec<f32>, // [vocab, hidden]
    pub bert_bias: Vec<f32>,       // [hidden]
    pub pe: Vec<f32>,              // [max_len, hidden]
    pub alpha: f32,
    pub x_scale: f32,
    pub vocab: usize,
    pub max_len: usize,
    pub hidden_dim: usize,
}

impl TextEmbedTable {
    pub fn load_from_onnx(path: &Path) -> Result<Self, String> {
        let bytes = fs::read(path)
            .map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
        let graph = parse_onnx_graph(&bytes)?;
        let emb_t = graph
            .inits
            .get("word_embeddings.weight")
            .ok_or("t2s_text_embed 缺少 word_embeddings.weight")?;
        if emb_t.dims.len() != 2 {
            return Err(format!("t2s_text_embed word_embeddings 维度异常: {:?}", emb_t.dims));
        }
        let vocab = emb_t.dims[0];
        let hidden_dim = emb_t.dims[1];
        let word_embeddings = emb_t.as_f32()?;

        let bert_bias = graph
            .inits
            .get("bert_bias")
            .ok_or("t2s_text_embed 缺少 bert_bias")?
            .as_f32()?;
        if bert_bias.len() != hidden_dim {
            return Err("t2s_text_embed bert_bias 长度不匹配".into());
        }

        let alpha = *graph
            .inits
            .get("alpha")
            .ok_or("t2s_text_embed 缺少 alpha")?
            .as_f32()?
            .first()
            .ok_or("t2s_text_embed alpha 为空")?;

        let pe_t = graph
            .inits
            .get("pe")
            .ok_or("t2s_text_embed 缺少 pe")?;
        let pe = pe_t.as_f32()?;
        let max_len = pe.len() / hidden_dim;
        let x_scale = extract_mul_scalar_const(&graph, "Add");

        Ok(Self {
            word_embeddings,
            bert_bias,
            pe,
            alpha,
            x_scale,
            vocab,
            max_len,
            hidden_dim,
        })
    }

    pub fn embed(&self, phoneme_ids: &[i64]) -> Result<Vec<f32>, String> {
        let seq_len = phoneme_ids.len();
        if seq_len > self.max_len {
            return Err(format!("文本音素长度超限 ({seq_len} > {})", self.max_len));
        }
        let h = self.hidden_dim;
        let mut out = vec![0.0f32; seq_len * h];
        for (t, &pid) in phoneme_ids.iter().enumerate() {
            if pid < 0 || (pid as usize) >= self.vocab {
                return Err(format!("音素 ID 越界: {pid} (vocab={})", self.vocab));
            }
            let emb_row = &self.word_embeddings[(pid as usize) * h..(pid as usize + 1) * h];
            let pe_row = &self.pe[t * h..(t + 1) * h];
            let dst = &mut out[t * h..(t + 1) * h];
            for d in 0..h {
                dst[d] = (emb_row[d] + self.bert_bias[d]) * self.x_scale + self.alpha * pe_row[d];
            }
        }
        Ok(out)
    }
}

pub struct AudioEmbedTable {
    pub word_embeddings: Vec<f32>, // [vocab, hidden]
    pub pe: Vec<f32>,              // [max_len, hidden]
    pub alpha: f32,
    pub x_scale: f32,
    pub vocab: usize,
    pub max_len: usize,
    pub hidden_dim: usize,
}

impl AudioEmbedTable {
    pub fn load_from_onnx(path: &Path) -> Result<Self, String> {
        let bytes = fs::read(path)
            .map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
        let graph = parse_onnx_graph(&bytes)?;
        let emb_t = graph
            .inits
            .get("word_embeddings.weight")
            .ok_or("t2s_audio_embed 缺少 word_embeddings.weight")?;
        if emb_t.dims.len() != 2 {
            return Err(format!("t2s_audio_embed word_embeddings 维度异常: {:?}", emb_t.dims));
        }
        let vocab = emb_t.dims[0];
        let hidden_dim = emb_t.dims[1];
        let word_embeddings = emb_t.as_f32()?;

        let alpha = *graph
            .inits
            .get("alpha")
            .ok_or("t2s_audio_embed 缺少 alpha")?
            .as_f32()?
            .first()
            .ok_or("t2s_audio_embed alpha 为空")?;

        // Find the PE table initializer ([max_len, hidden], typically `onnx::Gather_24` or `pe`)
        let pe_t = graph
            .inits
            .values()
            .find(|t| {
                t.name != "word_embeddings.weight"
                    && t.dtype == DTYPE_FLOAT
                    && t.dims.len() >= 2
                    && *t.dims.last().unwrap_or(&0) == hidden_dim
            })
            .ok_or("t2s_audio_embed 缺少位置编码表 pe")?;
        let pe = pe_t.as_f32()?;
        let max_len = pe.len() / hidden_dim;
        let x_scale = extract_mul_scalar_const(&graph, "word_embeddings");

        Ok(Self {
            word_embeddings,
            pe,
            alpha,
            x_scale,
            vocab,
            max_len,
            hidden_dim,
        })
    }

    pub fn embed(&self, tokens: &[i64], start_pos: usize) -> Result<Vec<f32>, String> {
        let seq_len = tokens.len();
        if start_pos + seq_len > self.max_len {
            return Err(format!(
                "音频位置索引超限 ({} > {})",
                start_pos + seq_len,
                self.max_len
            ));
        }
        let h = self.hidden_dim;
        let mut out = vec![0.0f32; seq_len * h];
        for (i, &tok) in tokens.iter().enumerate() {
            if tok < 0 || (tok as usize) >= self.vocab {
                return Err(format!("音频语义 token 越界: {tok} (vocab={})", self.vocab));
            }
            let emb_row = &self.word_embeddings[(tok as usize) * h..(tok as usize + 1) * h];
            let pe_row = &self.pe[(start_pos + i) * h..(start_pos + i + 1) * h];
            let dst = &mut out[i * h..(i + 1) * h];
            for d in 0..h {
                dst[d] = emb_row[d] * self.x_scale + self.alpha * pe_row[d];
            }
        }
        Ok(out)
    }
}

pub struct T2SLayerWeights {
    pub qkv_w: Vec<u16>,   // [3*H, H] transposed for row-major GEMV
    pub qkv_b: Vec<u16>,   // [3*H]
    pub out_w: Vec<u16>,   // [H, H]
    pub out_b: Vec<u16>,   // [H]
    pub norm1_w: Vec<f32>, // [H]
    pub norm1_b: Vec<f32>, // [H]
    pub w1: Vec<u16>,      // [FFN, H]
    pub b1: Vec<u16>,      // [FFN]
    pub w2: Vec<u16>,      // [H, FFN]
    pub b2: Vec<u16>,      // [H]
    pub norm2_w: Vec<f32>, // [H]
    pub norm2_b: Vec<f32>, // [H]
}

pub struct T2SModelWeights {
    pub num_layers: usize,
    pub hidden_dim: usize,
    pub ffn_dim: usize,
    pub vocab_size: usize,
    pub ln_eps: f32,
    pub layers: Vec<T2SLayerWeights>,
    pub predict_w: Vec<f32>,         // [vocab, H] transposed
    pub predict_b: Option<Vec<f32>>, // [vocab]
}

fn transpose_f16_bytes(raw: &[u8], rows_k: usize, cols_n: usize) -> Result<Vec<u16>, String> {
    if raw.len() != rows_k * cols_n * 2 {
        return Err(format!(
            "f16 matrix byte length mismatch: got {}, expected {}",
            raw.len(),
            rows_k * cols_n * 2
        ));
    }
    let mut dst = vec![0u16; rows_k * cols_n];
    // Blocked 16x16 transpose for L1 cache locality
    const BLK: usize = 16;
    for r0 in (0..rows_k).step_by(BLK) {
        let r_end = (r0 + BLK).min(rows_k);
        for c0 in (0..cols_n).step_by(BLK) {
            let c_end = (c0 + BLK).min(cols_n);
            for r in r0..r_end {
                let src_row = r * cols_n;
                for c in c0..c_end {
                    let off = (src_row + c) * 2;
                    dst[c * rows_k + r] = u16::from_le_bytes([raw[off], raw[off + 1]]);
                }
            }
        }
    }
    Ok(dst)
}

fn f16_bytes_to_u16(raw: &[u8], expected_len: usize) -> Result<Vec<u16>, String> {
    if raw.len() != expected_len * 2 {
        return Err(format!(
            "f16 vector byte length mismatch: got {}, expected {}",
            raw.len(),
            expected_len * 2
        ));
    }
    let mut dst = Vec::with_capacity(expected_len);
    for chunk in raw.chunks_exact(2) {
        dst.push(u16::from_le_bytes([chunk[0], chunk[1]]));
    }
    Ok(dst)
}

fn transpose_f32(src: &[f32], rows_k: usize, cols_n: usize) -> Result<Vec<f32>, String> {
    if src.len() != rows_k * cols_n {
        return Err("f32 matrix length mismatch".into());
    }
    let mut dst = vec![0.0f32; rows_k * cols_n];
    for r in 0..rows_k {
        let s = r * cols_n;
        for c in 0..cols_n {
            dst[c * rows_k + r] = src[s + c];
        }
    }
    Ok(dst)
}

impl T2SModelWeights {
    pub fn load_from_step_onnx(path: &Path, expected_layers: usize, hidden_dim: usize) -> Result<Self, String> {
        let bytes = fs::read(path)
            .map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
        let graph = parse_onnx_graph(&bytes)?;

        // Collect weight MatMul initializers in exact graph execution order.
        let mut weight_matmuls: Vec<&RawTensor<'_>> = Vec::with_capacity(expected_layers * 4 + 1);
        for node in &graph.nodes {
            if (node.op == "MatMul" || node.op == "Gemm")
                && node.inputs.len() >= 2
                && let Some(t) = graph.inits.get(&node.inputs[1])
            {
                weight_matmuls.push(t);
            }
        }
        if weight_matmuls.len() != expected_layers * 4 + 1 {
            return Err(format!(
                "t2s_step.onnx 权重 MatMul 数量不符: 实际 {}，期望 {}",
                weight_matmuls.len(),
                expected_layers * 4 + 1
            ));
        }

        let ffn_dim = *weight_matmuls[2]
            .dims
            .get(1)
            .ok_or("t2s_step.onnx 缺少 FFN 维度")?;
        let pred_t = weight_matmuls[expected_layers * 4];
        if pred_t.dims.len() != 2 || pred_t.dims[0] != hidden_dim {
            return Err(format!("predict_w 维度不符: {:?}", pred_t.dims));
        }
        let vocab_size = pred_t.dims[1];

        let ln_eps = graph
            .nodes
            .iter()
            .find(|n| n.op == "LayerNormalization")
            .and_then(|n| n.f_attrs.get("epsilon").copied())
            .unwrap_or(1e-5);

        // Extract and transpose all 24 layers in parallel across CPU cores.
        let layer_results: Vec<Result<T2SLayerWeights, String>> = std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(expected_layers);
            for i in 0..expected_layers {
                let w_qkv = weight_matmuls[i * 4];
                let w_out = weight_matmuls[i * 4 + 1];
                let w_mlp1 = weight_matmuls[i * 4 + 2];
                let w_mlp2 = weight_matmuls[i * 4 + 3];
                let inits = &graph.inits;
                handles.push(s.spawn(move || -> Result<T2SLayerWeights, String> {
                    if w_qkv.dims != [hidden_dim, hidden_dim * 3]
                        || w_out.dims != [hidden_dim, hidden_dim]
                        || w_mlp1.dims != [hidden_dim, ffn_dim]
                        || w_mlp2.dims != [ffn_dim, hidden_dim]
                    {
                        return Err(format!("layer {i} 权重矩阵维度不符"));
                    }
                    let req = |suffix: &str| -> Result<&RawTensor<'_>, String> {
                        let key = format!("layers.{i}.{suffix}");
                        inits
                            .get(&key)
                            .ok_or_else(|| format!("t2s_step.onnx 缺少 {key}"))
                    };
                    Ok(T2SLayerWeights {
                        qkv_w: transpose_f16_bytes(w_qkv.as_f16_bits()?, hidden_dim, hidden_dim * 3)?,
                        qkv_b: f16_bytes_to_u16(req("qkv_b")?.as_f16_bits()?, hidden_dim * 3)?,
                        out_w: transpose_f16_bytes(w_out.as_f16_bits()?, hidden_dim, hidden_dim)?,
                        out_b: f16_bytes_to_u16(req("out_b")?.as_f16_bits()?, hidden_dim)?,
                        norm1_w: req("norm1_w")?.as_f32()?,
                        norm1_b: req("norm1_b")?.as_f32()?,
                        w1: transpose_f16_bytes(w_mlp1.as_f16_bits()?, hidden_dim, ffn_dim)?,
                        b1: f16_bytes_to_u16(req("b1")?.as_f16_bits()?, ffn_dim)?,
                        w2: transpose_f16_bytes(w_mlp2.as_f16_bits()?, ffn_dim, hidden_dim)?,
                        b2: f16_bytes_to_u16(req("b2")?.as_f16_bits()?, hidden_dim)?,
                        norm2_w: req("norm2_w")?.as_f32()?,
                        norm2_b: req("norm2_b")?.as_f32()?,
                    })
                }));
            }
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_else(|_| Err("layer parse thread panicked".into())))
                .collect()
        });

        let mut layers = Vec::with_capacity(expected_layers);
        for res in layer_results {
            layers.push(res?);
        }

        let predict_w = transpose_f32(&pred_t.as_f32()?, hidden_dim, vocab_size)?;
        let predict_b = match graph.inits.get("predict_b") {
            Some(t) => Some(t.as_f32()?),
            None => None,
        };

        Ok(Self {
            num_layers: expected_layers,
            hidden_dim,
            ffn_dim,
            vocab_size,
            ln_eps,
            layers,
            predict_w,
            predict_b,
        })
    }
}
