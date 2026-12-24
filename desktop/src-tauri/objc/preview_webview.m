#import <WebKit/WebKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>

// 仅由 preview-* 的 with_webview 主线程回调调用。不持有跨回调的 WKWebView 指针。
void armil_preview_inspectable(void *ptr) {
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 130300
    if (@available(macOS 13.3, *)) {
        WKWebView *view = (__bridge WKWebView *)ptr;
        view.inspectable = YES;
    }
#endif
}

void armil_preview_history(void *ptr, bool forward) {
    WKWebView *view = (__bridge WKWebView *)ptr;
    if (forward) [view goForward];
    else [view goBack];
}

bool armil_preview_can_go(void *ptr, bool forward) {
    WKWebView *view = (__bridge WKWebView *)ptr;
    return forward ? view.canGoForward : view.canGoBack;
}

static const size_t kMaxEdge = 2400;
static const size_t kMaxBytes = 5 * 1024 * 1024;
typedef void (*ArmilSnapshotReply)(void *context, const void *bytes, size_t length, const char *mime);

// snapshotWidth 按点计；再以实际像素兜底，避免换屏/Retina 取整超限。白底也适用于无透明通道的 JPEG。
static NSBitmapImageRep *snapshotBitmap(CGImageRef image) {
    size_t w = CGImageGetWidth(image), h = CGImageGetHeight(image);
    if (!w || !h) return nil;
    CGFloat scale = MIN(1.0, (CGFloat)kMaxEdge / MAX(w, h));
    size_t width = MAX(1, (size_t)floor(w * scale));
    size_t height = MAX(1, (size_t)floor(h * scale));
    CGColorSpaceRef rgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef ctx = CGBitmapContextCreate(NULL, width, height, 8, 0, rgb, (CGBitmapInfo)kCGImageAlphaNoneSkipLast);
    CGColorSpaceRelease(rgb);
    if (!ctx) return nil;
    CGRect rect = CGRectMake(0, 0, width, height);
    CGContextSetRGBFillColor(ctx, 1, 1, 1, 1);
    CGContextFillRect(ctx, rect);
    CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
    CGContextDrawImage(ctx, rect, image);
    CGImageRef flattened = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    if (!flattened) return nil;
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:flattened];
    CGImageRelease(flattened);
    return rep;
}

// 无论成功或失败只回调一次；NSData 仅在回调期间借给 Rust，不触碰剪贴板或文件系统。
void armil_preview_capture(void *ptr, void *context, ArmilSnapshotReply reply) {
    WKWebView *view = (__bridge WKWebView *)ptr;
    CGRect bounds = view.bounds;
    if (CGRectIsEmpty(bounds)) {
        reply(context, NULL, 0, NULL);
        return;
    }
    WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
    config.rect = bounds;
    CGFloat pixels = MAX(bounds.size.width, bounds.size.height) * MAX(1.0, view.window.backingScaleFactor);
    config.snapshotWidth = @(MAX(1.0, floor(bounds.size.width * MIN(1.0, kMaxEdge / pixels))));
    [view takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
        CGImageRef cg = error ? NULL : [image CGImageForProposedRect:NULL context:nil hints:nil];
        if (!cg) {
            reply(context, NULL, 0, NULL);
            return;
        }
        // 只有不可变的 CGImage 跨线程；WebKit 回调不等待压缩，后台也不持有 NSImage / WKWebView。
        CGImageRetain(cg);
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            @autoreleasepool {
                NSBitmapImageRep *bitmap = snapshotBitmap(cg);
                CGImageRelease(cg);
                const char *mime = "image/png";
                NSData *data = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                if (data.length > kMaxBytes) {
                    mime = "image/jpeg";
                    data = [bitmap representationUsingType:NSBitmapImageFileTypeJPEG
                                               properties:@{ NSImageCompressionFactor: @0.86 }];
                }
                reply(context, data.length <= kMaxBytes ? data.bytes : NULL, data.length, mime);
            }
        });
    }];
}
