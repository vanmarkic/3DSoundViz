// vjmedia <input> <output.mp4>
// Turns any video AVFoundation can decode (ProRes 422/4444, ...) into one Chromium plays and seeks well:
// H.264, or HEVC when the frame is larger than H.264 hardware allows, or HEVC with alpha when the source is transparent.
// Short GOP and no B-frames, because the engine seeks frame by frame for reverse and scratch. Audio is dropped.
// Prints JSON lines: {"progress":0.42} ... then {"status":"converted"|"playable", ...}. Non-zero exit = cannot read.
import AVFoundation
import VideoToolbox

struct Failure: Error, CustomStringConvertible { let description: String; init(_ s: String) { description = s } }

func emit(_ o: [String: Any]) {
  guard let d = try? JSONSerialization.data(withJSONObject: o) else { return }
  FileHandle.standardOutput.write(d + Data([10]))
}

func fourCC(_ c: FourCharCode) -> String {
  String(bytes: [24, 16, 8, 0].map { UInt8((c >> $0) & 0xff) }, encoding: .ascii) ?? "????"
}

func hasAlpha(_ f: CMFormatDescription, _ codec: String) -> Bool {
  if let v = CMFormatDescriptionGetExtension(f, extensionKey: kCMFormatDescriptionExtension_ContainsAlphaChannel) as? Bool { return v }
  // Depth 32 is how QuickTime marks "RGB + alpha"; a ProRes 4444 file without alpha says 24.
  let depth = (CMFormatDescriptionGetExtension(f, extensionKey: kCMFormatDescriptionExtension_Depth) as? Int) ?? 24
  return depth == 32 && ["ap4h", "ap4x", "rle ", "png "].contains(codec)
}

@main struct Main {
  static func main() async {
    let a = CommandLine.arguments
    guard a.count == 3 else { fputs("usage: vjmedia <input> <output.mp4>\n", stderr); exit(2) }
    do { try await run(URL(fileURLWithPath: a[1]), URL(fileURLWithPath: a[2])) } catch {
      fputs("\(error)\n", stderr)
      exit(1)
    }
  }

  static func run(_ input: URL, _ output: URL) async throws {
    let asset = AVURLAsset(url: input)
    guard let track = try await asset.loadTracks(withMediaType: .video).first,
          let format = try await track.load(.formatDescriptions).first else { throw Failure("no video track") }
    let codec = fourCC(CMFormatDescriptionGetMediaSubType(format))
    let alpha = hasAlpha(format, codec)
    if ["avc1", "vp09", "av01"].contains(codec) || (["hvc1", "hev1"].contains(codec) && !alpha) {
      emit(["status": "playable", "codec": codec]); return
    }
    guard try await track.load(.isDecodable) else { throw Failure("AVFoundation cannot decode \(codec)") }

    let duration = try await asset.load(.duration).seconds
    let (size, transform, rate) = try await track.load(.naturalSize, .preferredTransform, .nominalFrameRate)
    let fps = rate > 0 ? Double(rate) : 30
    // Encoders want even dimensions.
    let w = max(2, Int(size.width) & ~1), h = max(2, Int(size.height) & ~1)

    let reader = try AVAssetReader(asset: asset)
    let pixel = alpha ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    let out = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: pixel])
    out.alwaysCopiesSampleData = false
    guard reader.canAdd(out) else { throw Failure("cannot read \(codec)") }
    reader.add(out)

    try? FileManager.default.removeItem(at: output)
    let writer = try AVAssetWriter(outputURL: output, fileType: .mp4)
    let type: AVVideoCodecType = alpha ? .hevcWithAlpha : (max(w, h) > 4096 || min(w, h) > 2304 ? .hevc : .h264)
    var props: [String: Any] = [
      AVVideoAverageBitRateKey: Int(min(120_000_000, max(4_000_000, Double(w * h) * fps * 0.3))),
      AVVideoMaxKeyFrameIntervalKey: 10,
      AVVideoAllowFrameReorderingKey: false,
      AVVideoExpectedSourceFrameRateKey: Int(fps.rounded())
    ]
    if type == .h264 { props[AVVideoProfileLevelKey] = AVVideoProfileLevelH264HighAutoLevel }
    if alpha { props[kVTCompressionPropertyKey_TargetQualityForAlpha as String] = 0.9 }
    var settings: [String: Any] = [AVVideoCodecKey: type, AVVideoWidthKey: w, AVVideoHeightKey: h, AVVideoCompressionPropertiesKey: props]
    if alpha && !writer.canApply(outputSettings: settings, forMediaType: .video) {
      // Not every encoder accepts a separate alpha quality.
      props[kVTCompressionPropertyKey_TargetQualityForAlpha as String] = nil
      settings[AVVideoCompressionPropertiesKey] = props
    }
    guard writer.canApply(outputSettings: settings, forMediaType: .video) else { throw Failure("no encoder for \(type.rawValue) \(w)x\(h)") }
    let sink = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    sink.expectsMediaDataInRealTime = false
    sink.transform = transform
    writer.add(sink)

    guard reader.startReading() else { throw reader.error ?? Failure("cannot start reading") }
    guard writer.startWriting() else { throw writer.error ?? Failure("cannot start writing") }
    writer.startSession(atSourceTime: .zero)
    var shown = -1
    try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
      var done = false
      sink.requestMediaDataWhenReady(on: DispatchQueue(label: "vjmedia")) {
        while !done && sink.isReadyForMoreMediaData {
          guard let s = out.copyNextSampleBuffer() else {
            done = true; sink.markAsFinished()
            if reader.status == .failed { c.resume(throwing: reader.error ?? Failure("read failed")) } else { c.resume() }
            return
          }
          if CMSampleBufferGetNumSamples(s) == 0 { continue }
          if !sink.append(s) {
            done = true; reader.cancelReading()
            c.resume(throwing: writer.error ?? Failure("write failed")); return
          }
          let p = duration > 0 ? min(1, CMSampleBufferGetPresentationTimeStamp(s).seconds / duration) : 0
          if Int(p * 100) > shown { shown = Int(p * 100); emit(["progress": p]) }
        }
      }
    }
    await writer.finishWriting()
    guard writer.status == .completed else { throw writer.error ?? Failure("could not finish the file") }
    emit(["status": "converted", "codec": codec, "alpha": alpha])
  }
}
