#![allow(non_camel_case_types)]
#![allow(dead_code)]
#![allow(unreachable_code)]

#[allow(unused_imports)]
use binschema_runtime::{BitStreamEncoder, BitStreamDecoder, Endianness, BitOrder, Result, BinSchemaError, EncodeContext, FieldValue};
#[allow(unused_imports)]
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq)]
pub enum ResourceRecordRdata {
    ARdata(ARdata),
    NSRdata(NSRdata),
    CNAMERdata(CNAMERdata),
}

impl ResourceRecordRdata {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        self.encode_with_context(&EncodeContext::measuring())
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, &EncodeContext::new())?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        match self {
            ResourceRecordRdata::ARdata(v) => {
                encoder.write_uint32(v.address, Endianness::BigEndian);
            }
            ResourceRecordRdata::NSRdata(v) => {
                let field_ctx = ctx.with_base_offset(encoder.byte_offset());
                v.nsdname.encode_into_with_context(encoder, &field_ctx)?;
            }
            ResourceRecordRdata::CNAMERdata(v) => {
                let field_ctx = ctx.with_base_offset(encoder.byte_offset());
                v.cname.encode_into_with_context(encoder, &field_ctx)?;
            }
        }
        Ok(())
    }

    pub fn type_name(&self) -> &'static str {
        match self {
            ResourceRecordRdata::ARdata(_) => "ARdata",
            ResourceRecordRdata::NSRdata(_) => "NSRdata",
            ResourceRecordRdata::CNAMERdata(_) => "CNAMERdata",
        }
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        // The bytes do not say which variant follows - try each in order until one succeeds
        let start = decoder.save();
        if let Ok(v) = ARdata::decode_with_decoder(decoder) {
            return Ok(ResourceRecordRdata::ARdata(v));
        }
        decoder.restore(start);
        if let Ok(v) = NSRdata::decode_with_decoder(decoder) {
            return Ok(ResourceRecordRdata::NSRdata(v));
        }
        decoder.restore(start);
        if let Ok(v) = CNAMERdata::decode_with_decoder(decoder) {
            return Ok(ResourceRecordRdata::CNAMERdata(v));
        }
        Err(binschema_runtime::BinSchemaError::InvalidVariant("no variant matched the input bytes".to_string()))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DnsMessageFlags {
    pub qr: u8,
    pub opcode: u8,
    pub aa: u8,
    pub tc: u8,
    pub rd: u8,
    pub ra: u8,
    pub z: u8,
    pub rcode: u8,
}

impl DnsMessageFlags {
    pub fn encode(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        encoder.write_bits(self.qr as u64, 1)?;
        encoder.write_bits(self.opcode as u64, 4)?;
        encoder.write_bits(self.aa as u64, 1)?;
        encoder.write_bits(self.tc as u64, 1)?;
        encoder.write_bits(self.rd as u64, 1)?;
        encoder.write_bits(self.ra as u64, 1)?;
        encoder.write_bits(self.z as u64, 3)?;
        encoder.write_bits(self.rcode as u64, 4)?;
        Ok(())
    }

    pub fn decode(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let qr_ = decoder.read_bits(1)? as u8;
        let opcode_ = decoder.read_bits(4)? as u8;
        let aa_ = decoder.read_bits(1)? as u8;
        let tc_ = decoder.read_bits(1)? as u8;
        let rd_ = decoder.read_bits(1)? as u8;
        let ra_ = decoder.read_bits(1)? as u8;
        let z_ = decoder.read_bits(3)? as u8;
        let rcode_ = decoder.read_bits(4)? as u8;
        Ok(Self {
            qr: qr_,
            opcode: opcode_,
            aa: aa_,
            tc: tc_,
            rd: rd_,
            ra: ra_,
            z: z_,
            rcode: rcode_,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Label(pub std::string::String);

impl Label {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        self.encode()
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into(&mut encoder)?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        encoder.write_length(self.0.chars().count() as u64, 1, Endianness::BigEndian)?;
        let string_bytes: Vec<u8> = self.0.chars().map(|c| c as u8).collect();
        for &b in string_bytes.iter() {
            encoder.write_uint8(b);
        }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let length = decoder.read_byte()? as usize;
        let bytes = decoder.read_bytes_vec(length)?;
        let value: std::string::String = bytes.iter().map(|&b| b as char).collect();
        Ok(Self(value))
    }
}

impl From<&str> for Label {
    fn from(s: &str) -> Self { Self(s.to_string()) }
}
impl From<std::string::String> for Label {
    fn from(s: std::string::String) -> Self { Self(s) }
}
impl From<Label> for std::string::String {
    fn from(w: Label) -> Self { w.0 }
}
impl std::ops::Deref for Label {
    type Target = str;
    fn deref(&self) -> &str { &self.0 }
}
impl AsRef<str> for Label {
    fn as_ref(&self) -> &str { &self.0 }
}
impl std::fmt::Display for Label {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(&self.0, f)
    }
}
impl PartialEq<str> for Label {
    fn eq(&self, other: &str) -> bool { self.0 == other }
}
impl PartialEq<&str> for Label {
    fn eq(&self, other: &&str) -> bool { self.0 == *other }
}
impl PartialEq<std::string::String> for Label {
    fn eq(&self, other: &std::string::String) -> bool { &self.0 == other }
}

#[derive(Debug, Clone, PartialEq)]
pub enum CompressedLabel {
    Label(Label),
    LabelPointer(LabelPointer),
}

impl CompressedLabel {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        self.encode_with_context(&EncodeContext::measuring())
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, &EncodeContext::new())?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        match self {
            CompressedLabel::Label(v) => {
                let bytes = v.encode()?;
                // Register non-reference string in compression dict
                if let Some(dict) = ctx.compression_dict() {
                    dict.borrow_mut().entry(bytes.clone()).or_insert(encoder.byte_offset());
                }
                for b in bytes { encoder.write_uint8(b); }
            }
            CompressedLabel::LabelPointer(v) => {
                let item_ctx = ctx.with_base_offset(encoder.byte_offset());
                v.encode_into_with_context(encoder, &item_ctx)?;
            }
        }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let value = decoder.peek_uint8()?;
        if value < 0xC0 {
            return Ok(CompressedLabel::Label(Label::decode_with_decoder(decoder)?));
        }
        if value >= 0xC0 {
            return Ok(CompressedLabel::LabelPointer(LabelPointer::decode_with_decoder(decoder)?));
        }
        Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {}", value)))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct LabelPointer(pub Label);

impl LabelPointer {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        self.encode_with_context(&EncodeContext::measuring())
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        self.encode_with_context(&EncodeContext::new())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        // Encode target value to get bytes for dict lookup
        let target_bytes = self.0.encode()?;

        // Check compression dictionary for existing encoding
        if let Some(dict) = ctx.compression_dict() {
            if let Some(&offset) = dict.borrow().get(&target_bytes) {
                // Found — write compression pointer
                encoder.write_uint16(0xC000u16 | (offset as u16 & 0x3FFFu16), Endianness::BigEndian);
                return Ok(());
            }
        }

        // Not found — record in dict and encode inline
        if let Some(dict) = ctx.compression_dict() {
            dict.borrow_mut().entry(target_bytes.clone()).or_insert(encoder.byte_offset());
        }
        for b in &target_bytes { encoder.write_uint8(*b); }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        // Read the reference value (uint16)
        let reference_value = decoder.read_uint16(Endianness::BigEndian)?;
        let offset = (reference_value & 0x3FFF) as usize;

        // Save current position and seek to the referenced offset
        let outer_view = decoder.view_input();
        decoder.seek(offset)?;

        // Decode the target type at the referenced position
        let value = Label::decode_with_decoder(decoder)?;

        // Restore position
        decoder.restore(outer_view);

        Ok(Self(value))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CompressedDomain {
    pub value: Vec<CompressedLabel>,
}

impl CompressedDomain {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        let mut ctx = EncodeContext::measuring();
        ctx.ensure_compression_dict();
        self.encode_with_context(&ctx)
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        let mut ctx = EncodeContext::new();
        ctx.ensure_compression_dict();
        self.encode_into_with_context(&mut encoder, &ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        for item in self.value.iter() {
            let item_ctx = ctx.with_base_offset(encoder.byte_offset());
            item.encode_into_with_context(encoder, &item_ctx)?;
        }
        // Skip null terminator if last item was a terminal variant
        let is_terminal = self.value.last().map_or(false, |last| {
            match last {
                CompressedLabel::LabelPointer(_) => true,
                _ => false,
            }
        });
        if !is_terminal {
            encoder.write_byte(0);
        }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let mut value_cursor = None;
        let mut value_: Vec<CompressedLabel> = Vec::new();
        loop {
            // Check for null terminator before decoding item
            if decoder.peek_uint8()? == 0 {
                decoder.read_byte()?; // Consume the null byte
                break;
            }
            decoder.next_item(&mut value_cursor)?;
            let item = CompressedLabel::decode_with_decoder(decoder)?;
            value_.push(item);
            // Check if item is a terminal variant (ends array without null byte)
            match &value_[value_.len() - 1] {
                CompressedLabel::LabelPointer(_) => break,
                _ => {}
            }
        }
        Ok(Self {
            value: value_,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Question {
    pub qname: CompressedDomain,
    pub qtype: u16,
    pub qclass: u16,
}

impl Question {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        let mut ctx = EncodeContext::measuring();
        ctx.ensure_compression_dict();
        self.encode_with_context(&ctx)
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        let mut ctx = EncodeContext::new();
        ctx.ensure_compression_dict();
        self.encode_into_with_context(&mut encoder, &ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        {
            let field_ctx = ctx.with_base_offset(encoder.byte_offset());
            self.qname.encode_into_with_context(encoder, &field_ctx)?;
        }
        encoder.write_u16_be(self.qtype);
        encoder.write_u16_be(self.qclass);
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let qname_ = CompressedDomain::decode_with_decoder(decoder)?;
        let qtype_ = decoder.read_u16_be()?;
        let qclass_ = decoder.read_u16_be()?;
        Ok(Self {
            qname: qname_,
            qtype: qtype_,
            qclass: qclass_,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ARdata {
    pub address: u32,
}

impl ARdata {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        self.encode()
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into(&mut encoder)?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        encoder.write_u32_be(self.address);
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let address_ = decoder.read_u32_be()?;
        Ok(Self {
            address: address_,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NSRdata {
    pub nsdname: CompressedDomain,
}

impl NSRdata {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        let mut ctx = EncodeContext::measuring();
        ctx.ensure_compression_dict();
        self.encode_with_context(&ctx)
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        let mut ctx = EncodeContext::new();
        ctx.ensure_compression_dict();
        self.encode_into_with_context(&mut encoder, &ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        {
            let field_ctx = ctx.with_base_offset(encoder.byte_offset());
            self.nsdname.encode_into_with_context(encoder, &field_ctx)?;
        }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let nsdname_ = CompressedDomain::decode_with_decoder(decoder)?;
        Ok(Self {
            nsdname: nsdname_,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CNAMERdata {
    pub cname: CompressedDomain,
}

impl CNAMERdata {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        let mut ctx = EncodeContext::measuring();
        ctx.ensure_compression_dict();
        self.encode_with_context(&ctx)
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        let mut ctx = EncodeContext::new();
        ctx.ensure_compression_dict();
        self.encode_into_with_context(&mut encoder, &ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        {
            let field_ctx = ctx.with_base_offset(encoder.byte_offset());
            self.cname.encode_into_with_context(encoder, &field_ctx)?;
        }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let cname_ = CompressedDomain::decode_with_decoder(decoder)?;
        Ok(Self {
            cname: cname_,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResourceRecord {
    pub name: CompressedDomain,
    pub r#type: u16,
    pub class: u16,
    pub ttl: u32,
    pub rdlength: u16,
    pub rdata: ResourceRecordRdata,
}

impl ResourceRecord {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        let mut ctx = EncodeContext::measuring();
        ctx.ensure_compression_dict();
        self.encode_with_context(&ctx)
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        let mut ctx = EncodeContext::new();
        ctx.ensure_compression_dict();
        self.encode_into_with_context(&mut encoder, &ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        {
            let field_ctx = ctx.with_base_offset(encoder.byte_offset());
            self.name.encode_into_with_context(encoder, &field_ctx)?;
        }
        encoder.write_u16_be(self.r#type);
        encoder.write_u16_be(self.class);
        encoder.write_u32_be(self.ttl);
        encoder.write_u16_be(self.rdlength);
        self.rdata.encode_into_with_context(encoder, ctx)?;
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let name_ = CompressedDomain::decode_with_decoder(decoder)?;
        let type_ = decoder.read_u16_be()?;
        let class_ = decoder.read_u16_be()?;
        let ttl_ = decoder.read_u32_be()?;
        let rdlength_ = decoder.read_u16_be()?;
        let rdata_ = if type_ == 1 {
            ResourceRecordRdata::ARdata(ARdata::decode_with_decoder(decoder)?)
        } else if type_ == 2 {
            ResourceRecordRdata::NSRdata(NSRdata::decode_with_decoder(decoder)?)
        } else if type_ == 5 {
            ResourceRecordRdata::CNAMERdata(CNAMERdata::decode_with_decoder(decoder)?)
        } else {
            return Err(binschema_runtime::BinSchemaError::InvalidVariant(format!("unknown discriminator value: {:?}", type_)));
        };
        Ok(Self {
            name: name_,
            r#type: type_,
            class: class_,
            ttl: ttl_,
            rdlength: rdlength_,
            rdata: rdata_,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DnsMessage {
    pub id: u16,
    pub flags: DnsMessageFlags,
    pub qdcount: u16,
    pub ancount: u16,
    pub nscount: u16,
    pub arcount: u16,
    pub questions: Vec<Question>,
    pub answers: Vec<ResourceRecord>,
    pub authority: Vec<ResourceRecord>,
    pub additional: Vec<ResourceRecord>,
}

impl DnsMessage {
    pub fn encode_measuring(&self) -> Result<Vec<u8>> {
        let mut ctx = EncodeContext::measuring();
        ctx.ensure_compression_dict();
        self.encode_with_context(&ctx)
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        let mut ctx = EncodeContext::new();
        ctx.ensure_compression_dict();
        self.encode_into_with_context(&mut encoder, &ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into(&self, encoder: &mut BitStreamEncoder) -> Result<()> {
        self.encode_into_with_context(encoder, &EncodeContext::new())
    }

    pub fn encode_with_context(&self, ctx: &EncodeContext) -> Result<Vec<u8>> {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        self.encode_into_with_context(&mut encoder, ctx)?;
        Ok(encoder.finish())
    }

    pub fn encode_into_with_context(&self, encoder: &mut BitStreamEncoder, ctx: &EncodeContext) -> Result<()> {
        encoder.write_u16_be(self.id);
        self.flags.encode(encoder)?;
        encoder.write_u16_be(self.qdcount);
        encoder.write_u16_be(self.ancount);
        encoder.write_u16_be(self.nscount);
        encoder.write_u16_be(self.arcount);
        for item in self.questions.iter() {
            let item_ctx = ctx.with_base_offset(encoder.byte_offset());
            item.encode_into_with_context(encoder, &item_ctx)?;
        }
        for item in self.answers.iter() {
            let item_ctx = ctx.with_base_offset(encoder.byte_offset());
            item.encode_into_with_context(encoder, &item_ctx)?;
        }
        for item in self.authority.iter() {
            let item_ctx = ctx.with_base_offset(encoder.byte_offset());
            item.encode_into_with_context(encoder, &item_ctx)?;
        }
        for item in self.additional.iter() {
            let item_ctx = ctx.with_base_offset(encoder.byte_offset());
            item.encode_into_with_context(encoder, &item_ctx)?;
        }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut decoder = BitStreamDecoder::new(bytes, BitOrder::MsbFirst);
        Self::decode_with_decoder(&mut decoder)
    }

    pub fn decode_with_decoder(decoder: &mut BitStreamDecoder) -> Result<Self> {
        let id_ = decoder.read_u16_be()?;
        let flags_ = DnsMessageFlags::decode(decoder)?;
        let qdcount_ = decoder.read_u16_be()?;
        let ancount_ = decoder.read_u16_be()?;
        let nscount_ = decoder.read_u16_be()?;
        let arcount_ = decoder.read_u16_be()?;
        let mut questions_ = Vec::with_capacity(decoder.capacity_hint_sized(qdcount_ as usize, 4));
        for _ in 0..qdcount_ as usize {
            let item = Question::decode_with_decoder(decoder)?;
            questions_.push(item);
        }
        let mut answers_ = Vec::with_capacity(decoder.capacity_hint_sized(ancount_ as usize, 10));
        for _ in 0..ancount_ as usize {
            let item = ResourceRecord::decode_with_decoder(decoder)?;
            answers_.push(item);
        }
        let mut authority_ = Vec::with_capacity(decoder.capacity_hint_sized(nscount_ as usize, 10));
        for _ in 0..nscount_ as usize {
            let item = ResourceRecord::decode_with_decoder(decoder)?;
            authority_.push(item);
        }
        let mut additional_ = Vec::with_capacity(decoder.capacity_hint_sized(arcount_ as usize, 10));
        for _ in 0..arcount_ as usize {
            let item = ResourceRecord::decode_with_decoder(decoder)?;
            additional_.push(item);
        }
        Ok(Self {
            id: id_,
            flags: flags_,
            qdcount: qdcount_,
            ancount: ancount_,
            nscount: nscount_,
            arcount: arcount_,
            questions: questions_,
            answers: answers_,
            authority: authority_,
            additional: additional_,
        })
    }
}
