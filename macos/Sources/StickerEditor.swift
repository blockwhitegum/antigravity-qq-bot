import AppKit
import ImageIO
import SwiftUI

// Decode a bounded first frame in the grid. Only animate the open editor.
struct StickerPreview: View {
    let client: BackendClient
    let id: String
    var animated = false
    @State private var image: NSImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                if animated {
                    AnimatedPreview(image: image)
                } else {
                    Image(nsImage: image).resizable().scaledToFit().padding(6)
                }
            } else if failed {
                Image(systemName: "photo").foregroundStyle(AuroraTheme.textMuted)
            } else { ProgressView().controlSize(.small) }
        }
        .task(id: id) {
            do {
                let data = try await client.collectionRequest("stickers/image?id=" + id)
                try Task.checkCancellation()
                if animated {
                    image = NSImage(data: data)
                } else {
                    let thumb = await Task.detached(priority: .utility) { () -> CGImage? in
                        let opts = [kCGImageSourceCreateThumbnailFromImageIfAbsent: true,
                                    kCGImageSourceThumbnailMaxPixelSize: 260,
                                    kCGImageSourceCreateThumbnailWithTransform: true] as [CFString: Any]
                        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
                        return CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary)
                    }.value
                    if let thumb { image = NSImage(cgImage: thumb, size: .zero) }
                }
                failed = image == nil
            } catch { failed = !Task.isCancelled }
        }
    }
}

private struct AnimatedPreview: NSViewRepresentable {
    let image: NSImage
    func makeNSView(context: Context) -> NSImageView {
        let view = NSImageView()
        view.animates = true
        view.imageScaling = .scaleProportionallyUpOrDown
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        view.image = image
        return view
    }
    func updateNSView(_ view: NSImageView, context: Context) {
        if view.image !== image { view.image = image }
    }
}

struct StickerEditor: View {
    let client: BackendClient
    @ObservedObject var store: CollectionStore
    let sticker: SavedSticker
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var selected: [String] = []
    @State private var enabled = false
    @State private var confirmRemove = false
    @State private var failure = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("表情详情").font(.title2.bold())
                Spacer()
                Toggle("允许使用", isOn: $enabled).toggleStyle(.switch).controlSize(.small)
            }
            HStack(spacing: 18) {
                StickerPreview(client: client, id: sticker.id, animated: true)
                    .frame(width: 148, height: 148)
                    .background(AuroraTheme.innerFill, in: RoundedRectangle(cornerRadius: 14))
                VStack(alignment: .leading, spacing: 10) {
                    Text("名字").font(.headline)
                    TextField("最多 24 字，可留空", text: $name).textFieldStyle(.roundedBorder)
                    Text("名字与反应标签对全部白名单会话可用，请避免写入个人信息。")
                        .fixedSize(horizontal: false, vertical: true)
                    Text("\(sticker.ext.uppercased())  ·  已使用 \(sticker.uses) 次")
                }.font(.callout).foregroundStyle(AuroraTheme.textMuted)
            }
            HStack {
                Text("适合什么反应？").font(.headline)
                Spacer()
                Text("已选 \(selected.count) / 3").font(.callout).foregroundStyle(AuroraTheme.textMuted)
            }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 6), spacing: 8) {
                ForEach(store.tags, id: \.self) { tag in
                    let active = selected.contains(tag)
                    Button {
                        if active { selected.removeAll { $0 == tag } }
                        else if selected.count < 3 { selected.append(tag) }
                    } label: {
                        Text(tag).font(.callout).frame(maxWidth: .infinity).padding(.vertical, 7)
                            .foregroundStyle(active ? AuroraTheme.accentCyan : AuroraTheme.textPrimary)
                            .background(active ? AuroraTheme.accentCyan.opacity(0.20) : Color.white.opacity(0.07),
                                        in: RoundedRectangle(cornerRadius: 8))
                    }.buttonStyle(.plain).disabled(!active && selected.count == 3)
                }
            }
            if !sticker.available {
                Text("原会话或发送人已不在允许范围内，这张表情暂不可用。").foregroundStyle(AuroraTheme.accentAmber)
            }
            if !failure.isEmpty { Text(failure).foregroundStyle(AuroraTheme.accentRose) }
            HStack {
                Button("移除表情") { confirmRemove = true }.buttonStyle(DangerButtonStyle())
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(GlassSecondaryButtonStyle())
                Button("保存") {
                    var body: [String: Any] = ["id": sticker.id, "action": "edit", "label": name, "enabled": enabled]
                    if !selected.isEmpty { body["tags"] = selected }
                    perform(body)
                }
                .keyboardShortcut(.defaultAction).buttonStyle(AuroraPrimaryButtonStyle())
                .disabled(name.count > 24 || (selected.isEmpty && !sticker.tags.isEmpty))
            }
        }
        .padding(24).frame(width: 530)
        .background(AuroraTheme.canvas).disabled(store.busy)
        .onAppear { name = sticker.label; selected = sticker.tags; enabled = sticker.enabled }
        .alert("移除这张表情？", isPresented: $confirmRemove) {
            Button("取消", role: .cancel) {}
            Button("移除", role: .destructive) { perform(["id": sticker.id, "action": "remove"]) }
        } message: { Text("移除后保留内容指纹，避免从历史记录中重复收藏。") }
    }

    private func perform(_ body: [String: Any]) {
        Task {
            if await store.update("stickers", body, client: client) { dismiss() }
            else { failure = store.error }
        }
    }
}
