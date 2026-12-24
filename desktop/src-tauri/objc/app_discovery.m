#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#include <string.h>

// 两个返回值都是独立的 UTF-8 副本，Rust 用 libc::free 释放。
char *agent_os_application_path(const char *bundle_id) {
    @autoreleasepool {
        NSString *identifier = [NSString stringWithUTF8String:bundle_id];
        if (!identifier) return NULL;
        NSURL *url = [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:identifier];
        if (!url.isFileURL) return NULL;
        const char *path = url.path.UTF8String;
        return path ? strdup(path) : NULL;
    }
}

// 直接读本次解析到的 plist，避免 NSBundle 缓存沿用被替换前的应用身份。
char *agent_os_bundle_identity(const char *plist_path) {
    @autoreleasepool {
        NSString *path = [NSString stringWithUTF8String:plist_path];
        if (!path) return NULL;
        NSDictionary *info = [NSDictionary dictionaryWithContentsOfURL:[NSURL fileURLWithPath:path] error:nil];
        id identifier = info[@"CFBundleIdentifier"];
        id executable = info[@"CFBundleExecutable"];
        if (![identifier isKindOfClass:NSString.class] || ![executable isKindOfClass:NSString.class]) return NULL;
        NSData *data = [NSJSONSerialization dataWithJSONObject:@[identifier, executable] options:0 error:nil];
        return data ? strndup(data.bytes, data.length) : NULL;
    }
}
