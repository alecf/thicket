def summarize(orders, threshold):
    count = 0
    total = 0
    largest = None
    for order in orders:
        value = order.total()
        if value < threshold:
            continue
        count += 1
        total += value
        if largest is None or value > largest.total():
            largest = order
    return {"count": count, "total": total, "largest": largest}
