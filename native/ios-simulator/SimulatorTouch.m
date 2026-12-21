#import "SimulatorTouch.h"

@protocol MearlDisplayEvents <NSObject>
- (long long)displayID;
- (long long)interfaceOrientation;
- (id)eventSynthesizer;
- (instancetype)initWithName:(NSString *)name displayID:(unsigned long long)display
        interfaceOrientation:(long long)orientation;
- (instancetype)initForTouchAtPoint:(CGPoint)position offset:(NSTimeInterval)offset;
- (void)moveToPoint:(CGPoint)point atOffset:(NSTimeInterval)offset;
- (void)liftUpAtOffset:(NSTimeInterval)offset;
- (void)addPointerEventPath:(id)path;
- (void)synthesizeEvent:(id)event completion:(void (^)(BOOL, NSError *))completion;
@end

NSInteger MearlSimulatorInterfaceOrientation(NSObject *app) {
    return [app respondsToSelector:@selector(interfaceOrientation)]
        ? [(id<MearlDisplayEvents>)app interfaceOrientation] : 0;
}

BOOL MearlSendSimulatorTouch(NSObject *device, NSObject *app, NSObject *screen,
                            CGPoint from, CGPoint to, NSTimeInterval seconds,
                            void (^completion)(BOOL, NSError *)) {
    Class recordClass = NSClassFromString(@"XCSynthesizedEventRecord");
    Class pathClass = NSClassFromString(@"XCPointerEventPath");
    if (![recordClass instancesRespondToSelector:@selector(initWithName:displayID:interfaceOrientation:)] ||
        ![pathClass instancesRespondToSelector:@selector(initForTouchAtPoint:offset:)] ||
        ![pathClass instancesRespondToSelector:@selector(moveToPoint:atOffset:)] ||
        ![pathClass instancesRespondToSelector:@selector(liftUpAtOffset:)] ||
        ![recordClass instancesRespondToSelector:@selector(addPointerEventPath:)] ||
        ![device respondsToSelector:@selector(eventSynthesizer)] ||
        ![app respondsToSelector:@selector(interfaceOrientation)] ||
        ![screen respondsToSelector:@selector(displayID)]) {
        return NO;
    }
    id<MearlDisplayEvents> synthesizer = [(id<MearlDisplayEvents>)device eventSynthesizer];
    if (![synthesizer respondsToSelector:@selector(synthesizeEvent:completion:)]) return NO;
    unsigned long long display = [(id<MearlDisplayEvents>)screen displayID];
    long long orientation = MearlSimulatorInterfaceOrientation(app);
    id<MearlDisplayEvents> event = [[recordClass alloc] initWithName:@"Mearl Simulator touch"
        displayID:display interfaceOrientation:orientation];
    id<MearlDisplayEvents> path = [[pathClass alloc] initForTouchAtPoint:from offset:0];
    if (!event || !path) return NO;
    if (!CGPointEqualToPoint(from, to)) {
        NSUInteger steps = MAX(2, (NSUInteger)ceil(seconds / 0.03));
        for (NSUInteger step = 1; step <= steps; ++step) {
            double progress = (double)step / steps;
            CGPoint point = CGPointMake(from.x + (to.x - from.x) * progress, from.y + (to.y - from.y) * progress);
            [path moveToPoint:point atOffset:seconds * progress];
        }
    }
    [path liftUpAtOffset:seconds + 0.03];
    [event addPointerEventPath:path];
    [synthesizer synthesizeEvent:event completion:completion];
    return YES;
}

BOOL MearlSendSimulatorMultiTouch(NSObject *device, NSObject *app, NSObject *screen,
                                  NSArray<NSValue *> *fromPoints, NSArray<NSValue *> *toPoints,
                                  NSTimeInterval seconds,
                                  void (^completion)(BOOL, NSError *)) {
    if (fromPoints.count == 0 || fromPoints.count != toPoints.count) return NO;
    Class recordClass = NSClassFromString(@"XCSynthesizedEventRecord");
    Class pathClass = NSClassFromString(@"XCPointerEventPath");
    if (![recordClass instancesRespondToSelector:@selector(initWithName:displayID:interfaceOrientation:)] ||
        ![pathClass instancesRespondToSelector:@selector(initForTouchAtPoint:offset:)] ||
        ![pathClass instancesRespondToSelector:@selector(moveToPoint:atOffset:)] ||
        ![pathClass instancesRespondToSelector:@selector(liftUpAtOffset:)] ||
        ![recordClass instancesRespondToSelector:@selector(addPointerEventPath:)] ||
        ![device respondsToSelector:@selector(eventSynthesizer)] ||
        ![app respondsToSelector:@selector(interfaceOrientation)] ||
        ![screen respondsToSelector:@selector(displayID)]) {
        return NO;
    }
    id<MearlDisplayEvents> synthesizer = [(id<MearlDisplayEvents>)device eventSynthesizer];
    if (![synthesizer respondsToSelector:@selector(synthesizeEvent:completion:)]) return NO;
    unsigned long long display = [(id<MearlDisplayEvents>)screen displayID];
    long long orientation = MearlSimulatorInterfaceOrientation(app);
    id<MearlDisplayEvents> event = [[recordClass alloc] initWithName:@"Mearl Simulator multi-touch"
        displayID:display interfaceOrientation:orientation];
    if (!event) return NO;
    NSUInteger steps = MAX(2, (NSUInteger)ceil(seconds / 0.03));
    for (NSUInteger idx = 0; idx < fromPoints.count; ++idx) {
        CGPoint from = fromPoints[idx].CGPointValue;
        CGPoint to = toPoints[idx].CGPointValue;
        id<MearlDisplayEvents> path = [[pathClass alloc] initForTouchAtPoint:from offset:0];
        if (!path) return NO;
        if (!CGPointEqualToPoint(from, to)) {
            for (NSUInteger step = 1; step <= steps; ++step) {
                double progress = (double)step / steps;
                CGPoint point = CGPointMake(from.x + (to.x - from.x) * progress, from.y + (to.y - from.y) * progress);
                [path moveToPoint:point atOffset:seconds * progress];
            }
        }
        [path liftUpAtOffset:seconds + 0.03];
        [event addPointerEventPath:path];
    }
    [synthesizer synthesizeEvent:event completion:completion];
    return YES;
}
