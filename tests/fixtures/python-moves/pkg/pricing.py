from pkg import clamp
from pkg.orders import describe


def discounted(price):
    return clamp(price * 0.9, 0, 1000)


def label(order):
    return "priced " + describe(order)
