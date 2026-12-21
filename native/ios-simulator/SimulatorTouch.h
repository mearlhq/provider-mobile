#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>

NS_ASSUME_NONNULL_BEGIN

NSInteger MearlSimulatorInterfaceOrientation(NSObject *app);

// Return NO when this XCTest version does not expose display-specific events.
BOOL MearlSendSimulatorTouch(NSObject *device, NSObject *app, NSObject *screen,
                            CGPoint from, CGPoint to, NSTimeInterval seconds,
                            void (^completion)(BOOL success, NSError * _Nullable error));

BOOL MearlSendSimulatorMultiTouch(NSObject *device, NSObject *app, NSObject *screen,
                                  NSArray<NSValue *> *fromPoints, NSArray<NSValue *> *toPoints,
                                  NSTimeInterval seconds,
                                  void (^completion)(BOOL success, NSError * _Nullable error));

NS_ASSUME_NONNULL_END
